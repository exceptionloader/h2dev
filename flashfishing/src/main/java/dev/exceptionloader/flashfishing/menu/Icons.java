package dev.exceptionloader.flashfishing.menu;

import dev.exceptionloader.flashfishing.config.Messages;
import net.kyori.adventure.text.Component;
import org.bukkit.Material;
import org.bukkit.inventory.ItemFlag;
import org.bukkit.inventory.ItemStack;

import java.util.List;

final class Icons {

    private Icons() {
    }

    static ItemStack icon(Material material, Component name, List<Component> lore) {
        ItemStack item = ItemStack.of(material);
        item.editMeta(meta -> {
            meta.customName(Messages.item(name));
            meta.lore(lore);
            meta.addItemFlags(ItemFlag.HIDE_ATTRIBUTES);
        });
        return item;
    }

    /**
     * Spalten, um n Einträge in einer 9er-Reihe zu zentrieren. Bis 5 Stück mit Lücke
     * dazwischen, das sieht im Fischbuch deutlich aufgeräumter aus.
     */
    static int[] centered(int n) {
        if (n <= 0) {
            return new int[0];
        }
        int[] columns = new int[Math.min(n, 9)];
        if (n <= 5) {
            int start = (9 - (2 * n - 1)) / 2;
            for (int i = 0; i < n; i++) {
                columns[i] = start + 2 * i;
            }
        } else {
            int start = (9 - columns.length) / 2;
            for (int i = 0; i < columns.length; i++) {
                columns[i] = start + i;
            }
        }
        return columns;
    }
}
