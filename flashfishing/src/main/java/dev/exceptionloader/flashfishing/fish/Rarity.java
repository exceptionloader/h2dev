package dev.exceptionloader.flashfishing.fish;

import java.util.Locale;

public enum Rarity {

    COMMON,
    UNCOMMON,
    RARE,
    EPIC,
    LEGENDARY;

    public String key() {
        return name().toLowerCase(Locale.ROOT);
    }

    public boolean atLeast(Rarity other) {
        return ordinal() >= other.ordinal();
    }

    public static Rarity parse(String raw) {
        try {
            return valueOf(raw.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("Unbekannte Seltenheit: " + raw);
        }
    }
}
