package dev.exceptionloader.flashfishing;

import dev.exceptionloader.flashfishing.angler.ProfileCache;
import dev.exceptionloader.flashfishing.angler.ServerRecords;
import dev.exceptionloader.flashfishing.antifarm.AntiFarm;
import dev.exceptionloader.flashfishing.command.FishingCommand;
import dev.exceptionloader.flashfishing.config.Messages;
import dev.exceptionloader.flashfishing.config.Settings;
import dev.exceptionloader.flashfishing.contest.ContestManager;
import dev.exceptionloader.flashfishing.economy.EconomyBridge;
import dev.exceptionloader.flashfishing.economy.SellService;
import dev.exceptionloader.flashfishing.economy.VaultEconomy;
import dev.exceptionloader.flashfishing.fish.CatchRoller;
import dev.exceptionloader.flashfishing.fish.FishItems;
import dev.exceptionloader.flashfishing.fish.FishRegistry;
import dev.exceptionloader.flashfishing.fish.FishType;
import dev.exceptionloader.flashfishing.listener.ConnectionListener;
import dev.exceptionloader.flashfishing.listener.FishingListener;
import dev.exceptionloader.flashfishing.listener.MenuListener;
import dev.exceptionloader.flashfishing.menu.Menu;
import dev.exceptionloader.flashfishing.storage.AnglerStore;
import dev.exceptionloader.flashfishing.storage.ContestStore;
import dev.exceptionloader.flashfishing.storage.Database;
import io.papermc.paper.plugin.lifecycle.event.types.LifecycleEvents;
import io.papermc.paper.threadedregions.scheduler.ScheduledTask;
import org.bukkit.Bukkit;
import org.bukkit.configuration.InvalidConfigurationException;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.entity.Player;
import org.bukkit.plugin.PluginManager;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

public final class FlashFishing extends JavaPlugin {

    private volatile Settings settings;
    private volatile Messages messages;
    private volatile FishRegistry fish;

    private Database database;
    private AnglerStore anglers;
    private ProfileCache profiles;
    private ServerRecords records;
    private FishItems items;
    private CatchRoller roller;
    private AntiFarm antiFarm;
    private EconomyBridge economy;
    private SellService sales;
    private ContestManager contests;
    private ScheduledTask cleanupTask;

    @Override
    public void onEnable() {
        try {
            loadFiles();
        } catch (IllegalArgumentException e) {
            getLogger().severe("Fehler in der Konfiguration: " + e.getMessage());
            getServer().getPluginManager().disablePlugin(this);
            return;
        }

        try {
            database = new Database(settings.database(), getLogger());
            database.createTables();
        } catch (Exception e) {
            getLogger().severe("Keine Verbindung zur Datenbank: " + Database.rootMessage(e));
            getLogger().severe("Bitte die Zugangsdaten in der config.yml prüfen, FlashFishing wird deaktiviert.");
            if (database != null) {
                database.close();
                database = null;
            }
            getServer().getPluginManager().disablePlugin(this);
            return;
        }

        anglers = new AnglerStore(database);
        profiles = new ProfileCache(anglers, getLogger());
        records = new ServerRecords();
        items = new FishItems(this, this::settings, this::messages);
        roller = new CatchRoller(this::settings, this::fish);
        antiFarm = new AntiFarm(this::settings);
        economy = getServer().getPluginManager().getPlugin("Vault") != null
                ? new VaultEconomy(getLogger())
                : EconomyBridge.NONE;
        if (economy == EconomyBridge.NONE) {
            getLogger().warning("Vault fehlt, Fische können nicht verkauft werden.");
        }
        sales = new SellService(this);
        contests = new ContestManager(this, new ContestStore(database, getLogger()));

        PluginManager pm = getServer().getPluginManager();
        pm.registerEvents(new ConnectionListener(this), this);
        pm.registerEvents(new FishingListener(this), this);
        pm.registerEvents(new MenuListener(), this);

        getLifecycleManager().registerEventHandler(LifecycleEvents.COMMANDS,
                event -> FishingCommand.register(this, event.registrar()));

        anglers.records()
                .thenAccept(records::replaceAll)
                .exceptionally(error -> {
                    getLogger().warning("Serverrekorde konnten nicht geladen werden: " + Database.rootMessage(error));
                    return null;
                });
        contests.start();

        // bei einem Reload sind schon Spieler online
        for (Player player : Bukkit.getOnlinePlayers()) {
            profiles.load(player.getUniqueId(), player.getName());
        }

        cleanupTask = Bukkit.getAsyncScheduler().runAtFixedRate(this, task -> {
            antiFarm.cleanup(System.currentTimeMillis());
            profiles.removeOffline();
        }, 5, 5, TimeUnit.MINUTES);
    }

    @Override
    public void onDisable() {
        if (cleanupTask != null) {
            cleanupTask.cancel();
        }
        if (contests != null) {
            contests.shutdown();
        }
        closeMenus();
        if (database != null) {
            database.close();
        }
        // erst jetzt sind alle Abschlüsse gespeichert, also kann sicher ausgezahlt werden
        if (contests != null) {
            contests.flushPayouts();
        }
    }

    /**
     * Liest config.yml, fish.yml und die Sprachdateien. Erst wenn alles fehlerfrei eingelesen ist,
     * wird umgeschaltet, ein Tippfehler beim Reload lässt also die alte Config aktiv.
     */
    private void loadFiles() {
        saveDefaultConfig();
        if (!new File(getDataFolder(), "fish.yml").exists()) {
            saveResource("fish.yml", false);
        }
        YamlConfiguration config = readYaml("config.yml");
        // fehlende Abschnitte kommen aus der config.yml im Jar
        try (InputStream in = getResource("config.yml")) {
            if (in != null) {
                config.setDefaults(YamlConfiguration.loadConfiguration(new InputStreamReader(in, StandardCharsets.UTF_8)));
            }
        } catch (IOException e) {
            getLogger().warning("config.yml im Jar nicht lesbar: " + e.getMessage());
        }

        Settings newSettings = Settings.load(config, getLogger()::warning);
        FishRegistry newFish = FishRegistry.load(readYaml("fish.yml"), getLogger()::warning);
        Messages newMessages = Messages.load(this, newSettings.defaultLang(), newSettings.clientLocale());

        for (String id : newSettings.contest().speciesPool()) {
            if (newFish.get(id) == null) {
                getLogger().warning("contest.species-pool: einen Fisch '" + id + "' gibt es nicht");
            }
        }
        for (FishType type : newFish.all()) {
            if (type.bait() != null && !newSettings.baits().containsKey(type.bait())) {
                getLogger().warning("Lieblingsköder von " + type.id() + " (" + type.bait() + ") steht nicht unter baits");
            }
        }

        settings = newSettings;
        fish = newFish;
        messages = newMessages;
    }

    /**
     * Bukkits loadConfiguration verschluckt Syntaxfehler und liefert eine leere Datei. Dann würden still
     * die Standardwerte laufen (andere Termine, andere Preise). Hier gibt es stattdessen einen klaren Fehler.
     */
    private YamlConfiguration readYaml(String name) {
        YamlConfiguration yaml = new YamlConfiguration();
        try {
            yaml.load(new File(getDataFolder(), name));
        } catch (IOException | InvalidConfigurationException e) {
            String message = String.valueOf(e.getMessage()).lines().limit(3).reduce((a, b) -> a + " " + b.trim()).orElse("");
            throw new IllegalArgumentException(name + " ist kaputt: " + message);
        }
        return yaml;
    }

    /** @return null wenn alles geklappt hat, sonst die Fehlermeldung */
    public String reload() {
        try {
            loadFiles();
            return null;
        } catch (IllegalArgumentException e) {
            return e.getMessage();
        }
    }

    // Menüs schließen, damit nach einem Plugin-Reload keiner mehr in einem toten Menü hängt
    private void closeMenus() {
        for (Player player : Bukkit.getOnlinePlayers()) {
            try {
                if (Bukkit.isOwnedByCurrentRegion(player)
                        && player.getOpenInventory().getTopInventory().getHolder(false) instanceof Menu) {
                    player.closeInventory();
                }
            } catch (RuntimeException ignored) {
                // beim Herunterfahren egal
            }
        }
    }

    public Settings settings() {
        return settings;
    }

    public Messages messages() {
        return messages;
    }

    public FishRegistry fish() {
        return fish;
    }

    public AnglerStore anglers() {
        return anglers;
    }

    public ProfileCache profiles() {
        return profiles;
    }

    public ServerRecords records() {
        return records;
    }

    public FishItems items() {
        return items;
    }

    public CatchRoller roller() {
        return roller;
    }

    public AntiFarm antiFarm() {
        return antiFarm;
    }

    public EconomyBridge economy() {
        return economy;
    }

    public SellService sales() {
        return sales;
    }

    public ContestManager contests() {
        return contests;
    }
}
