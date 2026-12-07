package dev.exceptionloader.flashfishing.config;

import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.TextDecoration;
import net.kyori.adventure.text.minimessage.MiniMessage;
import net.kyori.adventure.text.minimessage.tag.resolver.Placeholder;
import net.kyori.adventure.text.minimessage.tag.resolver.TagResolver;
import org.bukkit.Bukkit;
import org.bukkit.command.CommandSender;
import org.bukkit.configuration.InvalidConfigurationException;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.entity.Player;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;
import java.util.logging.Logger;

public final class Messages {

    private static final MiniMessage MINI = MiniMessage.miniMessage();

    private final Map<Lang, YamlConfiguration> files;
    private final Map<Lang, TagResolver> prefixes = new EnumMap<>(Lang.class);
    private final Lang fallback;
    private final boolean clientLocale;
    private final Logger logger;
    private final Set<String> reportedMissing = ConcurrentHashMap.newKeySet();

    private Messages(Map<Lang, YamlConfiguration> files, Lang fallback, boolean clientLocale, Logger logger) {
        this.files = files;
        this.fallback = fallback;
        this.clientLocale = clientLocale;
        this.logger = logger;
        for (Lang lang : Lang.values()) {
            prefixes.put(lang, Placeholder.parsed("prefix", files.get(lang).getString("prefix", "")));
        }
    }

    public static Messages load(JavaPlugin plugin, Lang fallback, boolean clientLocale) {
        Map<Lang, YamlConfiguration> files = new EnumMap<>(Lang.class);
        for (Lang lang : Lang.values()) {
            String path = "lang/" + lang.code() + ".yml";
            File file = new File(plugin.getDataFolder(), path);
            if (!file.exists()) {
                plugin.saveResource(path, false);
            }
            YamlConfiguration bundled = bundled(plugin, path);
            YamlConfiguration yaml = new YamlConfiguration();
            String problem = null;
            try {
                yaml.load(file);
            } catch (IOException | InvalidConfigurationException e) {
                problem = "hatte einen Syntaxfehler";
            }
            // Texte mit geänderten Platzhaltern würden sonst kaputt angezeigt
            if (problem == null && yaml.getInt("version", 0) < bundled.getInt("version", 0)) {
                problem = "war veraltet";
            }

            if (problem != null) {
                File backup = new File(file.getParentFile(), lang.code() + ".yml.old");
                if ((!backup.exists() || backup.delete()) && file.renameTo(backup)) {
                    plugin.saveResource(path, true);
                    yaml = YamlConfiguration.loadConfiguration(file);
                    plugin.getLogger().warning(path + " " + problem + " und wurde ersetzt, die alte Datei liegt unter " + backup.getName());
                } else {
                    plugin.getLogger().warning(path + " " + problem + ", es gelten die Standardtexte");
                    yaml = new YamlConfiguration();
                }
            }

            // fehlende Schlüssel kommen aus der Datei im Jar
            yaml.setDefaults(bundled);
            files.put(lang, yaml);
        }
        return new Messages(files, fallback, clientLocale, plugin.getLogger());
    }

    private static YamlConfiguration bundled(JavaPlugin plugin, String path) {
        try (InputStream in = plugin.getResource(path)) {
            if (in != null) {
                return YamlConfiguration.loadConfiguration(new InputStreamReader(in, StandardCharsets.UTF_8));
            }
        } catch (Exception e) {
            plugin.getLogger().warning("Konnte " + path + " nicht aus dem Jar lesen: " + e.getMessage());
        }
        return new YamlConfiguration();
    }

    public Lang lang(CommandSender sender) {
        if (clientLocale && sender instanceof Player player) {
            return Lang.of(player.locale(), fallback);
        }
        return fallback;
    }

    public Lang fallback() {
        return fallback;
    }

    public String raw(Lang lang, String key) {
        String value = files.get(lang).getString(key);
        if (value == null) {
            missing(lang, key);
            return key;
        }
        return value;
    }

    public List<String> rawList(Lang lang, String key) {
        YamlConfiguration yaml = files.get(lang);
        if (!yaml.isList(key)) {
            missing(lang, key);
            return List.of(key);
        }
        return yaml.getStringList(key);
    }

    public Component get(Lang lang, String key, TagResolver... resolvers) {
        return parse(lang, raw(lang, key), resolvers);
    }

    /** Für Lore: ein Eintrag pro Zeile, ohne den kursiven Standard von Minecraft. */
    public List<Component> lore(Lang lang, String key, TagResolver... resolvers) {
        List<Component> lines = new ArrayList<>();
        for (String line : rawList(lang, key)) {
            lines.add(item(parse(lang, line, resolvers)));
        }
        return lines;
    }

    public Component parse(Lang lang, String input, TagResolver... resolvers) {
        return MINI.deserialize(input, TagResolver.resolver(prefixes.get(lang), TagResolver.resolver(resolvers)));
    }

    public void send(CommandSender to, String key, TagResolver... resolvers) {
        to.sendMessage(get(lang(to), key, resolvers));
    }

    /** An alle online, jeder in seiner Sprache. Die Platzhalter hängen oft von der Sprache ab. */
    public void broadcast(String key, Function<Lang, TagResolver> resolvers) {
        Map<Lang, Component> rendered = new EnumMap<>(Lang.class);
        for (Player player : Bukkit.getOnlinePlayers()) {
            Lang lang = lang(player);
            player.sendMessage(rendered.computeIfAbsent(lang, l -> get(l, key, resolvers.apply(l))));
        }
        Bukkit.getConsoleSender().sendMessage(rendered.computeIfAbsent(fallback, l -> get(l, key, resolvers.apply(l))));
    }

    public void actionBar(Player player, String key, TagResolver... resolvers) {
        player.sendActionBar(get(lang(player), key, resolvers));
    }

    public static Component item(Component component) {
        return component.decorationIfAbsent(TextDecoration.ITALIC, TextDecoration.State.FALSE);
    }

    private void missing(Lang lang, String key) {
        if (reportedMissing.add(lang.code() + ":" + key)) {
            logger.warning("Text fehlt in lang/" + lang.code() + ".yml: " + key);
        }
    }
}
