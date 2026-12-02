package dev.exceptionloader.flashfishing.config;

import java.util.Locale;

public enum Lang {

    DE(Locale.GERMANY),
    EN(Locale.US);

    private final Locale locale;

    Lang(Locale locale) {
        this.locale = locale;
    }

    public Locale locale() {
        return locale;
    }

    public String code() {
        return name().toLowerCase(Locale.ROOT);
    }

    public static Lang of(Locale locale, Lang fallback) {
        if (locale == null) {
            return fallback;
        }
        return switch (locale.getLanguage()) {
            case "de" -> DE;
            case "en" -> EN;
            default -> fallback;
        };
    }

    public static Lang parse(String code) {
        for (Lang lang : values()) {
            if (lang.code().equalsIgnoreCase(code.trim())) {
                return lang;
            }
        }
        throw new IllegalArgumentException("Sprache " + code + " gibt es nicht (de oder en)");
    }
}
