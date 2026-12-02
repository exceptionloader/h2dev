package dev.exceptionloader.flashfishing.fish;

import java.util.List;
import java.util.Locale;

/**
 * Wann und wo ein Fisch beißt. Biome werden als einfache Muster mit * angegeben,
 * z.B. "*ocean" oder "deep_*ocean".
 */
public record Conditions(List<String> biomes, Time time, Weather weather) {

    public static final Conditions ANYWHERE = new Conditions(List.of(), Time.ANY, Weather.ANY);

    public enum Time { ANY, DAY, NIGHT }

    public enum Weather { ANY, CLEAR, RAIN, THUNDER }

    public Conditions {
        biomes = biomes.stream().map(b -> b.toLowerCase(Locale.ROOT)).toList();
    }

    public boolean matches(String biomeKey, boolean night, boolean raining, boolean thundering) {
        boolean timeOk = switch (time) {
            case ANY -> true;
            case DAY -> !night;
            case NIGHT -> night;
        };
        boolean weatherOk = switch (weather) {
            case ANY -> true;
            case CLEAR -> !raining;
            case RAIN -> raining;
            case THUNDER -> thundering;
        };
        return timeOk && weatherOk && matchesBiome(biomeKey);
    }

    public boolean matchesBiome(String biomeKey) {
        if (biomes.isEmpty()) {
            return true;
        }
        String full = biomeKey.toLowerCase(Locale.ROOT);
        String path = full.substring(full.indexOf(':') + 1);
        for (String pattern : biomes) {
            if (glob(pattern, pattern.indexOf(':') >= 0 ? full : path)) {
                return true;
            }
        }
        return false;
    }

    static boolean glob(String pattern, String text) {
        String[] parts = pattern.split("\\*", -1);
        if (parts.length == 1) {
            return pattern.equals(text);
        }
        if (!text.startsWith(parts[0])) {
            return false;
        }
        int pos = parts[0].length();
        for (int i = 1; i < parts.length - 1; i++) {
            int found = text.indexOf(parts[i], pos);
            if (found < 0) {
                return false;
            }
            pos = found + parts[i].length();
        }
        String last = parts[parts.length - 1];
        return text.length() - pos >= last.length() && text.endsWith(last);
    }
}
