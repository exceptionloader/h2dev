package dev.exceptionloader.flashfishing.fish;

import dev.exceptionloader.flashfishing.config.Lang;
import org.bukkit.Material;
import org.bukkit.NamespacedKey;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.configuration.file.YamlConfiguration;
import org.jspecify.annotations.Nullable;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.EnumMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Consumer;

public final class FishRegistry {

    public static final int MAX_PER_RARITY = 9;

    private final Map<String, FishType> byId;
    private final Map<Rarity, List<FishType>> byRarity;

    private FishRegistry(Map<String, FishType> byId) {
        this.byId = byId;
        this.byRarity = new EnumMap<>(Rarity.class);
        for (Rarity rarity : Rarity.values()) {
            byRarity.put(rarity, List.of());
        }
        byId.values().stream()
                .sorted(Comparator.comparing(FishType::rarity))
                .forEach(type -> {
                    List<FishType> list = new ArrayList<>(byRarity.get(type.rarity()));
                    list.add(type);
                    byRarity.put(type.rarity(), List.copyOf(list));
                });
    }

    /**
     * Liest fish.yml. Kaputte Einträge werden übersprungen und über {@code warn} gemeldet,
     * damit ein Tippfehler nicht gleich das ganze Plugin lahmlegt.
     */
    public static FishRegistry load(YamlConfiguration yaml, Consumer<String> warn) {
        ConfigurationSection root = yaml.getConfigurationSection("fish");
        if (root == null) {
            throw new IllegalArgumentException("fish.yml hat keinen Abschnitt 'fish'");
        }

        Map<String, FishType> fish = new LinkedHashMap<>();
        Map<Rarity, Integer> perRarity = new EnumMap<>(Rarity.class);

        for (String id : root.getKeys(false)) {
            ConfigurationSection section = root.getConfigurationSection(id);
            if (section == null) {
                continue;
            }
            try {
                FishType type = parse(id.toLowerCase(Locale.ROOT), section);
                int count = perRarity.merge(type.rarity(), 1, Integer::sum);
                if (count > MAX_PER_RARITY) {
                    warn.accept("Fisch " + id + " übersprungen: mehr als " + MAX_PER_RARITY
                            + " Fische mit Seltenheit " + type.rarity().key() + " passen nicht ins Fischbuch");
                    continue;
                }
                fish.put(type.id(), type);
            } catch (IllegalArgumentException e) {
                warn.accept("Fisch " + id + " übersprungen: " + e.getMessage());
            }
        }

        if (fish.isEmpty()) {
            throw new IllegalArgumentException("In fish.yml ist kein einziger gültiger Fisch");
        }
        return new FishRegistry(fish);
    }

    private static FishType parse(String id, ConfigurationSection section) {
        if (id.length() > 32 || !id.matches("[a-z0-9_-]+")) {
            throw new IllegalArgumentException("ID darf nur a-z, 0-9, _ und - enthalten (max. 32 Zeichen)");
        }

        Rarity rarity = Rarity.parse(section.getString("rarity", ""));
        Material material = material(section.getString("material", "COD"));

        List<Double> size = section.getDoubleList("size");
        if (size.size() != 2 || size.get(0) <= 0 || size.get(1) < size.get(0)) {
            throw new IllegalArgumentException("size muss [min, max] sein, z.B. [20, 45]");
        }

        String modelRaw = section.getString("model");
        NamespacedKey model = null;
        if (modelRaw != null && !modelRaw.isBlank()) {
            model = NamespacedKey.fromString(modelRaw);
            if (model == null) {
                throw new IllegalArgumentException("model " + modelRaw + " ist kein gültiger Key");
            }
        }

        Conditions conditions = new Conditions(
                section.getStringList("biomes"),
                enumValue(Conditions.Time.class, section.getString("time", "any")),
                enumValue(Conditions.Weather.class, section.getString("weather", "any")));

        String baitRaw = section.getString("bait");
        Material bait = baitRaw == null ? null : material(baitRaw);

        Map<Lang, FishType.Texts> texts = new EnumMap<>(Lang.class);
        for (Lang lang : Lang.values()) {
            String name = localized(section, "name", lang);
            if (name == null) {
                continue;
            }
            texts.put(lang, new FishType.Texts(
                    name,
                    orEmpty(localized(section, "article", lang)),
                    orEmpty(localized(section, "hint", lang)),
                    orEmpty(localized(section, "lore", lang))));
        }
        if (texts.isEmpty()) {
            throw new IllegalArgumentException("kein Name angegeben");
        }

        double weight = section.getDouble("weight", 1);
        double price = section.getDouble("price", 1);
        if (weight <= 0 || price < 0) {
            throw new IllegalArgumentException("weight muss > 0 und price >= 0 sein");
        }

        return new FishType(id, rarity, material, model, size.get(0), size.get(1),
                conditions, bait, weight, price, texts);
    }

    private static @Nullable String localized(ConfigurationSection section, String key, Lang lang) {
        if (section.isConfigurationSection(key)) {
            return section.getString(key + "." + lang.code());
        }
        // einfacher String gilt für alle Sprachen
        return section.getString(key);
    }

    private static String orEmpty(@Nullable String value) {
        return value == null ? "" : value;
    }

    private static Material material(String raw) {
        Material material = Material.matchMaterial(raw);
        if (material == null || !material.isItem()) {
            throw new IllegalArgumentException("Material " + raw + " gibt es nicht");
        }
        return material;
    }

    private static <E extends Enum<E>> E enumValue(Class<E> type, String raw) {
        try {
            return Enum.valueOf(type, raw.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("'" + raw + "' ist kein gültiger Wert");
        }
    }

    public @Nullable FishType get(String id) {
        return byId.get(id);
    }

    public Collection<FishType> all() {
        return byId.values();
    }

    public List<FishType> of(Rarity rarity) {
        return byRarity.get(rarity);
    }

    public int size() {
        return byId.size();
    }
}
