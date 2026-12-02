package dev.exceptionloader.flashfishing.util;

import dev.exceptionloader.flashfishing.config.Lang;

import java.text.DecimalFormat;
import java.text.DecimalFormatSymbols;
import java.util.EnumMap;
import java.util.Map;

public final class Formats {

    // DecimalFormat ist nicht threadsafe, und wir formatieren von mehreren Region-Threads aus
    private static final ThreadLocal<Map<Lang, DecimalFormat>> ONE_DECIMAL = ThreadLocal.withInitial(() -> {
        Map<Lang, DecimalFormat> map = new EnumMap<>(Lang.class);
        for (Lang lang : Lang.values()) {
            map.put(lang, new DecimalFormat("#,##0.0", DecimalFormatSymbols.getInstance(lang.locale())));
        }
        return map;
    });

    private static final ThreadLocal<Map<Lang, DecimalFormat>> WHOLE = ThreadLocal.withInitial(() -> {
        Map<Lang, DecimalFormat> map = new EnumMap<>(Lang.class);
        for (Lang lang : Lang.values()) {
            map.put(lang, new DecimalFormat("#,##0", DecimalFormatSymbols.getInstance(lang.locale())));
        }
        return map;
    });

    private Formats() {
    }

    /** 42.3 -> "42,3" auf Deutsch, "42.3" auf Englisch */
    public static String decimal(double value, Lang lang) {
        return ONE_DECIMAL.get().get(lang).format(value);
    }

    public static String whole(long value, Lang lang) {
        return WHOLE.get().get(lang).format(value);
    }

    /** Restzeit als m:ss bzw. h:mm:ss */
    public static String duration(long millis) {
        long seconds = Math.max(0, (millis + 999) / 1000);
        long h = seconds / 3600;
        long m = (seconds % 3600) / 60;
        long s = seconds % 60;
        if (h > 0) {
            return String.format("%d:%02d:%02d", h, m, s);
        }
        return String.format("%d:%02d", m, s);
    }

    public static String progressBar(double fraction, int length) {
        int filled = (int) Math.round(Math.clamp(fraction, 0.0, 1.0) * length);
        return "<color:#FFFA35>" + "|".repeat(filled) + "</color:#FFFA35><dark_gray>" + "|".repeat(length - filled);
    }
}
