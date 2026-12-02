package dev.exceptionloader.flashfishing.config;

import dev.exceptionloader.flashfishing.angler.Leveling;
import dev.exceptionloader.flashfishing.contest.ContestMode;
import dev.exceptionloader.flashfishing.contest.ContestSchedule;
import dev.exceptionloader.flashfishing.fish.Rarity;
import dev.exceptionloader.flashfishing.fish.RarityConfig;
import net.kyori.adventure.text.format.TextColor;
import org.bukkit.Material;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.configuration.file.FileConfiguration;

import java.time.Duration;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Collections;
import java.util.EnumMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.function.Consumer;

/**
 * Alles aus der config.yml, einmal eingelesen und danach unveränderlich.
 * Beim Reload wird einfach ein neues Objekt gebaut.
 */
public record Settings(
        Lang defaultLang,
        boolean clientLocale,
        DatabaseSettings database,
        Set<String> disabledWorlds,
        Map<Rarity, RarityConfig> rarities,
        CatchSettings catching,
        Map<Material, Double> baits,
        double favoriteBaitFactor,
        List<Find> finds,
        Leveling leveling,
        SellSettings selling,
        AntiFarmSettings antiFarm,
        ContestSettings contest
) {

    public record DatabaseSettings(String host, int port, String name, String user, String password,
                                   String tablePrefix, Map<String, String> properties) {
    }

    public record CatchSettings(double junkChance, List<Material> junk, double findChance, double sizeSkew,
                                boolean vanillaExp, Rarity announceFrom, Rarity announceRecordsFrom,
                                double luckBonusPerLevel) {
    }

    /** note = Flaschenpost mit zufälligem Zettel aus der Sprachdatei */
    public record Find(String id, Material material, double weight, boolean note) {
    }

    public record SellSettings(double sizeFactorMin, double sizeFactorMax) {
    }

    public record AntiFarmSettings(boolean requireOpenWater, double depletion, double recoveryPerMinute,
                                   double reducedBelow, double emptyBelow, double waitMultiplier,
                                   int idleCatches) {
    }

    public record Reward(double money, List<String> commands) {
    }

    public record ContestSettings(boolean enabled, ContestSchedule schedule, List<Integer> announceBefore,
                                  int minParticipants, List<ContestMode> modes, List<String> speciesPool,
                                  boolean bossbar, Map<Integer, Reward> rewards) {

        public Duration duration() {
            return schedule.duration();
        }
    }

    public RarityConfig rarity(Rarity rarity) {
        return rarities.get(rarity);
    }

    public static Settings load(FileConfiguration config, Consumer<String> warn) {
        Lang lang = Lang.parse(config.getString("language.default", "de"));
        boolean clientLocale = config.getBoolean("language.use-client-locale", true);

        Set<String> disabledWorlds = new HashSet<>();
        for (String world : config.getStringList("disabled-worlds")) {
            disabledWorlds.add(world.toLowerCase(Locale.ROOT));
        }

        Map<Material, Double> baits = new LinkedHashMap<>();
        ConfigurationSection baitSection = config.getConfigurationSection("baits");
        if (baitSection != null) {
            for (String key : baitSection.getKeys(false)) {
                Material material = Material.matchMaterial(key);
                if (material == null) {
                    warn.accept("Köder " + key + " gibt es nicht, wird ignoriert");
                    continue;
                }
                baits.put(material, Math.max(0, baitSection.getDouble(key, 1)));
            }
        }

        return new Settings(
                lang,
                clientLocale,
                database(section(config, "database")),
                Collections.unmodifiableSet(disabledWorlds),
                rarities(section(config, "rarities")),
                catching(section(config, "catch"), warn),
                Collections.unmodifiableMap(baits),
                Math.max(1, config.getDouble("favorite-bait-factor", 4)),
                finds(config.getConfigurationSection("finds"), warn),
                leveling(section(config, "leveling")),
                new SellSettings(
                        config.getDouble("selling.size-factor-min", 0.6),
                        config.getDouble("selling.size-factor-max", 1.6)),
                antiFarm(section(config, "anti-farm")),
                contest(section(config, "contest"), warn));
    }

    private static ConfigurationSection section(ConfigurationSection parent, String path) {
        ConfigurationSection section = parent.getConfigurationSection(path);
        if (section == null) {
            throw new IllegalArgumentException("Abschnitt '" + path + "' fehlt in der config.yml");
        }
        return section;
    }

    private static DatabaseSettings database(ConfigurationSection s) {
        String prefix = s.getString("table-prefix", "ff_");
        // landet direkt im SQL, deshalb nur harmlose Zeichen
        if (!prefix.matches("[A-Za-z0-9_]{0,16}")) {
            throw new IllegalArgumentException("database.table-prefix darf nur A-Z, 0-9 und _ enthalten");
        }
        Map<String, String> properties = new LinkedHashMap<>();
        ConfigurationSection props = s.getConfigurationSection("properties");
        if (props != null) {
            for (String key : props.getKeys(false)) {
                properties.put(key, String.valueOf(props.get(key)));
            }
        }
        return new DatabaseSettings(
                s.getString("host", "localhost"),
                s.getInt("port", 3306),
                s.getString("name", "flash"),
                s.getString("user", "root"),
                s.getString("password", ""),
                prefix,
                properties);
    }

    private static Map<Rarity, RarityConfig> rarities(ConfigurationSection s) {
        Map<Rarity, RarityConfig> map = new EnumMap<>(Rarity.class);
        for (Rarity rarity : Rarity.values()) {
            ConfigurationSection r = s.getConfigurationSection(rarity.key());
            if (r == null) {
                throw new IllegalArgumentException("rarities." + rarity.key() + " fehlt");
            }
            TextColor color = TextColor.fromHexString(r.getString("color", "#FFFFFF"));
            if (color == null) {
                throw new IllegalArgumentException("rarities." + rarity.key() + ".color ist keine Hex-Farbe");
            }
            map.put(rarity, new RarityConfig(
                    color,
                    Math.max(0, r.getDouble("weight")),
                    Math.max(0, r.getInt("xp")),
                    Math.max(0, r.getDouble("price")),
                    Math.max(0, r.getDouble("contest-points")),
                    r.getDouble("level-bonus", 0)));
        }
        return Collections.unmodifiableMap(map);
    }

    private static CatchSettings catching(ConfigurationSection s, Consumer<String> warn) {
        List<Material> junk = new ArrayList<>();
        for (String raw : s.getStringList("junk")) {
            Material material = Material.matchMaterial(raw);
            if (material == null || !material.isItem()) {
                warn.accept("Müll-Item " + raw + " gibt es nicht");
                continue;
            }
            junk.add(material);
        }
        if (junk.isEmpty()) {
            junk.add(Material.STICK);
        }
        return new CatchSettings(
                clamp01(s.getDouble("junk-chance", 0.05)),
                List.copyOf(junk),
                clamp01(s.getDouble("find-chance", 0.01)),
                Math.max(0.1, s.getDouble("size-skew", 1.7)),
                s.getBoolean("vanilla-exp", true),
                Rarity.parse(s.getString("announce-from", "legendary")),
                Rarity.parse(s.getString("announce-records-from", "rare")),
                Math.max(0, s.getDouble("luck-bonus-per-level", 0.06)));
    }

    private static List<Find> finds(ConfigurationSection s, Consumer<String> warn) {
        if (s == null) {
            return List.of();
        }
        List<Find> finds = new ArrayList<>();
        for (String id : s.getKeys(false)) {
            Material material = Material.matchMaterial(s.getString(id + ".material", ""));
            double weight = s.getDouble(id + ".weight", 1);
            if (material == null || !material.isItem() || weight <= 0) {
                warn.accept("Fund " + id + " ist ungültig und wird ignoriert");
                continue;
            }
            finds.add(new Find(id, material, weight, s.getBoolean(id + ".note", false)));
        }
        return List.copyOf(finds);
    }

    private static Leveling leveling(ConfigurationSection s) {
        return new Leveling(
                Math.max(1, s.getInt("max-level", 50)),
                Math.max(1, s.getDouble("base", 40)),
                Math.max(0.5, s.getDouble("exponent", 1.4)),
                Math.max(0, s.getDouble("size-xp-bonus", 0.5)));
    }

    private static AntiFarmSettings antiFarm(ConfigurationSection s) {
        double reduced = clamp01(s.getDouble("spot.reduced-below", 0.4));
        double empty = Math.min(reduced, clamp01(s.getDouble("spot.empty-below", 0.15)));
        return new AntiFarmSettings(
                s.getBoolean("require-open-water", true),
                clamp01(s.getDouble("spot.depletion", 0.025)),
                Math.max(0, s.getDouble("spot.recovery-per-minute", 0.0125)),
                reduced,
                empty,
                Math.max(1, s.getDouble("spot.wait-multiplier", 2)),
                Math.max(0, s.getInt("idle-catches", 6)));
    }

    private static ContestSettings contest(ConfigurationSection s, Consumer<String> warn) {
        ZoneId zone;
        try {
            zone = ZoneId.of(s.getString("timezone", "Europe/Berlin"));
        } catch (Exception e) {
            throw new IllegalArgumentException("contest.timezone ist keine gültige Zeitzone");
        }
        int minutes = Math.max(1, s.getInt("duration-minutes", 30));
        ContestSchedule schedule = ContestSchedule.parse(s.getStringList("schedule"), zone, Duration.ofMinutes(minutes));

        List<Integer> announce = s.getIntegerList("announce-before").stream()
                .filter(m -> m > 0)
                .sorted(Collections.reverseOrder())
                .toList();

        List<ContestMode> modes = new ArrayList<>();
        for (String raw : s.getStringList("modes")) {
            try {
                modes.add(ContestMode.valueOf(raw.trim().toUpperCase(Locale.ROOT)));
            } catch (IllegalArgumentException e) {
                warn.accept("Wettbewerbsmodus " + raw + " gibt es nicht (points oder species)");
            }
        }
        if (modes.isEmpty()) {
            modes.add(ContestMode.POINTS);
        }

        Map<Integer, Reward> rewards = new TreeMap<>();
        ConfigurationSection rewardSection = s.getConfigurationSection("rewards");
        if (rewardSection != null) {
            for (String key : rewardSection.getKeys(false)) {
                int place;
                try {
                    place = Integer.parseInt(key);
                } catch (NumberFormatException e) {
                    warn.accept("contest.rewards." + key + " ist kein Platz");
                    continue;
                }
                rewards.put(place, new Reward(
                        Math.max(0, rewardSection.getDouble(key + ".money")),
                        List.copyOf(rewardSection.getStringList(key + ".commands"))));
            }
        }

        List<String> pool = s.getStringList("species-pool").stream()
                .map(id -> id.toLowerCase(Locale.ROOT))
                .toList();

        return new ContestSettings(
                s.getBoolean("enabled", true),
                schedule,
                announce,
                Math.max(1, s.getInt("min-participants", 3)),
                List.copyOf(modes),
                pool,
                s.getBoolean("bossbar", true),
                Collections.unmodifiableMap(rewards));
    }

    private static double clamp01(double value) {
        return Math.clamp(value, 0.0, 1.0);
    }
}
