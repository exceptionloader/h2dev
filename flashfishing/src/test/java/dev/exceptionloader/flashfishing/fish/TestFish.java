package dev.exceptionloader.flashfishing.fish;

import dev.exceptionloader.flashfishing.config.Lang;
import net.kyori.adventure.text.format.NamedTextColor;

import java.util.EnumMap;
import java.util.Map;

final class TestFish {

    private TestFish() {
    }

    static FishType fish(String id, Rarity rarity, double min, double max) {
        return new FishType(id, rarity, null, null, min, max, Conditions.ANYWHERE, null, 1, 1,
                Map.of(Lang.DE, new FishType.Texts(id, "einen", "", "")));
    }

    /** Gewichte wie in der Standard-Config */
    static Map<Rarity, RarityConfig> rarities() {
        Map<Rarity, RarityConfig> map = new EnumMap<>(Rarity.class);
        map.put(Rarity.COMMON, new RarityConfig(NamedTextColor.GRAY, 620, 4, 3, 1, 0));
        map.put(Rarity.UNCOMMON, new RarityConfig(NamedTextColor.GREEN, 250, 9, 9, 3, 0.01));
        map.put(Rarity.RARE, new RarityConfig(NamedTextColor.BLUE, 95, 22, 30, 8, 0.015));
        map.put(Rarity.EPIC, new RarityConfig(NamedTextColor.LIGHT_PURPLE, 28, 55, 110, 22, 0.02));
        map.put(Rarity.LEGENDARY, new RarityConfig(NamedTextColor.GOLD, 7, 150, 650, 70, 0.025));
        return map;
    }
}
