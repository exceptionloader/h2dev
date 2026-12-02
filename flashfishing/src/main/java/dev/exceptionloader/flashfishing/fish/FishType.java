package dev.exceptionloader.flashfishing.fish;

import dev.exceptionloader.flashfishing.config.Lang;
import org.bukkit.Material;
import org.bukkit.NamespacedKey;
import org.jspecify.annotations.Nullable;

import java.util.Map;

public record FishType(
        String id,
        Rarity rarity,
        Material material,
        @Nullable NamespacedKey model,
        double minSize,
        double maxSize,
        Conditions conditions,
        @Nullable Material bait,
        double weight,
        double priceFactor,
        Map<Lang, Texts> texts
) {

    /** Name, Artikel (Akkusativ), Hinweis fürs Fischbuch und ein kurzer Spruch. */
    public record Texts(String name, String article, String hint, String lore) {
    }

    public Texts text(Lang lang) {
        Texts text = texts.get(lang);
        return text != null ? text : texts.values().iterator().next();
    }

    public boolean fits(double size) {
        return size >= minSize && size <= maxSize;
    }

    /** 0 = kleinstmöglich, 1 = größtmöglich */
    public double relativeSize(double size) {
        if (maxSize <= minSize) {
            return 1;
        }
        return Math.clamp((size - minSize) / (maxSize - minSize), 0.0, 1.0);
    }
}
