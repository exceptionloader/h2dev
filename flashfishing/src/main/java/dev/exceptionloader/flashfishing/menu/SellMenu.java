package dev.exceptionloader.flashfishing.menu;

import dev.exceptionloader.flashfishing.FlashFishing;
import dev.exceptionloader.flashfishing.angler.AnglerProfile;
import dev.exceptionloader.flashfishing.config.Lang;
import dev.exceptionloader.flashfishing.config.Messages;
import dev.exceptionloader.flashfishing.fish.FishData;
import dev.exceptionloader.flashfishing.fish.FishType;
import dev.exceptionloader.flashfishing.fish.Rarity;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.minimessage.tag.resolver.Placeholder;
import org.bukkit.Material;
import org.bukkit.entity.Player;
import org.bukkit.inventory.ItemStack;

import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

/**
 * Zeigt die Fische aus dem Inventar des Spielers, an derselben Stelle wie im Inventar.
 * Hier wird nichts hineingelegt, das Menü ist nur eine Ansicht. Verkauft wird direkt
 * aus dem Spielerinventar.
 */
public final class SellMenu extends Menu {

    private static final int BACK_SLOT = 45;
    private static final int SELL_ALL_SLOT = 48;
    private static final int SELL_KEEP_SLOT = 50;
    private static final int EMPTY_SLOT = 22;

    private final FlashFishing ff;

    public SellMenu(FlashFishing plugin, Player viewer) {
        super(plugin, viewer, 6, plugin.messages().get(plugin.messages().lang(viewer), "sell.title"));
        this.ff = plugin;
        refresh();
    }

    public void refresh() {
        clear();
        Messages messages = ff.messages();
        Lang lang = messages.lang(viewer);

        List<FishData> all = new ArrayList<>();
        List<FishData> withoutTrophies = new ArrayList<>();
        double totalAll = 0;
        double totalWithoutTrophies = 0;

        ItemStack[] storage = viewer.getInventory().getStorageContents();
        for (int i = 0; i < storage.length && i < 36; i++) {
            Optional<FishData> read = ff.items().read(storage[i]);
            if (read.isEmpty()) {
                continue;
            }
            FishData data = read.get();
            FishType type = ff.fish().get(data.fishId());
            if (type == null || !type.fits(data.size())) {
                continue;
            }
            double price = ff.sales().price(type, data.size());

            all.add(data);
            totalAll += price;
            if (!type.rarity().atLeast(Rarity.EPIC)) {
                withoutTrophies.add(data);
                totalWithoutTrophies += price;
            }

            // Hotbar (0-8) unten, wie im eigenen Inventar
            int slot = i < 9 ? 27 + i : i - 9;
            // Trophäen nur per Shift-Klick, damit kein legendärer Fisch aus Versehen weg ist
            boolean trophy = type.rarity().atLeast(Rarity.EPIC);
            set(slot, displayItem(storage[i], price, trophy, lang), event -> {
                if (trophy && !event.isShiftClick()) {
                    messages.send(viewer, "sell.trophy-shift");
                    return;
                }
                ff.sales().sell(viewer, List.of(data), this);
            });
        }

        set(BACK_SLOT, Icons.icon(Material.ARROW, messages.get(lang, "sell.back-name"), List.of()), event -> later(() -> {
            AnglerProfile profile = ff.profiles().get(viewer.getUniqueId());
            if (profile != null) {
                new FishBookMenu(ff, viewer, profile).open();
            } else {
                viewer.closeInventory();
            }
        }));

        if (all.isEmpty()) {
            set(EMPTY_SLOT, Icons.icon(Material.FISHING_ROD,
                    messages.get(lang, "sell.empty-name"), messages.lore(lang, "sell.empty-lore")));
            return;
        }

        set(SELL_ALL_SLOT, Icons.icon(Material.EMERALD, messages.get(lang, "sell.all-name"),
                messages.lore(lang, "sell.all-lore",
                        Placeholder.unparsed("amount", String.valueOf(all.size())),
                        Placeholder.unparsed("price", ff.economy().format(totalAll)))),
                event -> ff.sales().sell(viewer, all, this));

        if (!withoutTrophies.isEmpty() && withoutTrophies.size() < all.size()) {
            set(SELL_KEEP_SLOT, Icons.icon(Material.ITEM_FRAME, messages.get(lang, "sell.keep-name"),
                    messages.lore(lang, "sell.keep-lore",
                            Placeholder.unparsed("amount", String.valueOf(withoutTrophies.size())),
                            Placeholder.unparsed("price", ff.economy().format(totalWithoutTrophies)))),
                    event -> ff.sales().sell(viewer, withoutTrophies, this));
        }
    }

    private ItemStack displayItem(ItemStack original, double price, boolean trophy, Lang lang) {
        ItemStack display = ff.items().displayCopy(original);
        display.editMeta(meta -> {
            List<Component> lore = meta.lore() == null ? new ArrayList<>() : new ArrayList<>(meta.lore());
            lore.addAll(ff.messages().lore(lang, trophy ? "sell.trophy-lore" : "sell.fish-lore",
                    Placeholder.unparsed("price", ff.economy().format(price))));
            meta.lore(lore);
        });
        return display;
    }
}
