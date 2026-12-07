package dev.exceptionloader.flashfishing.economy;

import dev.exceptionloader.flashfishing.FlashFishing;
import dev.exceptionloader.flashfishing.Perms;
import dev.exceptionloader.flashfishing.config.Settings;
import dev.exceptionloader.flashfishing.fish.CatchTable;
import dev.exceptionloader.flashfishing.fish.FishData;
import dev.exceptionloader.flashfishing.fish.FishType;
import dev.exceptionloader.flashfishing.menu.SellMenu;
import dev.exceptionloader.flashfishing.storage.AnglerStore.SaleResult;
import dev.exceptionloader.flashfishing.storage.Database;
import net.kyori.adventure.text.minimessage.tag.resolver.Placeholder;
import org.bukkit.Bukkit;
import org.bukkit.entity.Player;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.PlayerInventory;
import org.jspecify.annotations.Nullable;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Verkauf in drei Schritten:
 * 1. Spieler-Thread: Fische aus dem Inventar einsammeln (noch nichts entfernen)
 * 2. DB-Thread: jeden Fisch als verkauft markieren, was schon verkauft war, fällt raus
 * 3. Spieler-Thread: verkaufte Fische entfernen, Geld auszahlen
 * Die Datenbank entscheidet, nicht das Item. Ein kopierter Fisch bringt also kein zweites Mal Geld.
 */
public final class SellService {

    private final FlashFishing plugin;
    private final Set<UUID> busy = ConcurrentHashMap.newKeySet();

    public SellService(FlashFishing plugin) {
        this.plugin = plugin;
    }

    public double price(FishType type, double size) {
        Settings settings = plugin.settings();
        return CatchTable.price(settings.rarity(type.rarity()).price(), type.priceFactor(), type.relativeSize(size),
                settings.selling().sizeFactorMin(), settings.selling().sizeFactorMax());
    }

    /** Muss auf dem Region-Thread des Spielers aufgerufen werden. */
    public void sell(Player player, List<FishData> fish, @Nullable SellMenu menu) {
        if (!player.hasPermission(Perms.SELL)) {
            plugin.messages().send(player, "general.no-permission");
            return;
        }
        if (!plugin.economy().available()) {
            plugin.messages().send(player, "sell.no-economy");
            return;
        }
        if (fish.isEmpty()) {
            plugin.messages().send(player, "sell.nothing");
            return;
        }
        UUID uuid = player.getUniqueId();
        if (!busy.add(uuid)) {
            plugin.messages().send(player, "sell.busy");
            return;
        }

        // Preise jetzt festhalten, die Config könnte sich bis zur Antwort ändern
        Map<UUID, Double> prices = new HashMap<>();
        List<FishData> valid = new ArrayList<>();
        int invalid = 0;
        for (FishData data : fish) {
            // Original und Kopie im selben Verkauf: nur einmal anfragen, die Kopie fliegt beim Entfernen mit raus
            if (prices.containsKey(data.catchId())) {
                continue;
            }
            FishType type = plugin.fish().get(data.fishId());
            if (type == null || !type.fits(data.size())) {
                invalid++;
                continue;
            }
            prices.put(data.catchId(), price(type, data.size()));
            valid.add(data);
        }
        if (valid.isEmpty()) {
            busy.remove(uuid);
            plugin.messages().send(player, "sell.invalid");
            return;
        }

        int invalidCount = invalid;
        plugin.anglers().sell(valid, uuid, System.currentTimeMillis()).whenComplete((results, error) -> {
            boolean scheduled = player.getScheduler().execute(plugin,
                    () -> finish(player, results, error, prices, invalidCount, menu),
                    () -> playerGone(uuid, player.getName(), results, prices),
                    1L);
            if (!scheduled) {
                playerGone(uuid, player.getName(), results, prices);
            }
        });
    }

    private void finish(Player player, @Nullable Map<UUID, SaleResult> results, @Nullable Throwable error,
                        Map<UUID, Double> prices, int invalid, @Nullable SellMenu menu) {
        busy.remove(player.getUniqueId());
        if (error != null || results == null) {
            plugin.getLogger().warning("Verkauf von " + player.getName() + " fehlgeschlagen: "
                    + (error != null ? Database.rootMessage(error) : "keine Antwort"));
            plugin.messages().send(player, "sell.failed");
            return;
        }

        int sold = 0;
        int duped = 0;
        double total = 0;
        for (Map.Entry<UUID, SaleResult> entry : results.entrySet()) {
            int removed = removeFromInventory(player, entry.getKey());
            int copies = entry.getValue() == SaleResult.SOLD ? removed - 1 : Math.max(1, removed);
            if (entry.getValue() == SaleResult.SOLD) {
                sold++;
                total += prices.get(entry.getKey());
            }
            if (copies > 0) {
                duped += copies;
                plugin.getLogger().warning(player.getName() + " hatte " + copies + " Kopie(n) des Fischs "
                        + entry.getKey() + ", wahrscheinlich ein Duplikat. Die Kopien wurden entfernt.");
            }
        }
        total = Math.round(total * 100) / 100.0;

        if (sold > 0) {
            if (plugin.economy().deposit(player, total)) {
                String key = sold == 1 ? "sell.sold-one" : "sell.sold-many";
                plugin.messages().send(player, key,
                        Placeholder.unparsed("amount", String.valueOf(sold)),
                        Placeholder.unparsed("price", plugin.economy().format(total)));
            } else {
                plugin.getLogger().severe(player.getName() + " hat " + sold + " Fische für " + total
                        + " verkauft, aber die Auszahlung ist fehlgeschlagen. Bitte manuell erstatten.");
                plugin.messages().send(player, "sell.failed");
            }
        }
        if (duped > 0) {
            plugin.messages().send(player, "sell.duped", Placeholder.unparsed("amount", String.valueOf(duped)));
        }
        if (invalid > 0) {
            plugin.messages().send(player, "sell.invalid");
        }
        if (menu != null && menu.isOpen()) {
            menu.refresh();
        }
    }

    /**
     * Spieler ist zwischen Klick und Antwort der Datenbank rausgegangen. Die Fische sind dann schon als
     * verkauft markiert, also wenigstens das Geld auszahlen. Die Items bleiben wertlos im Inventar.
     */
    private void playerGone(UUID uuid, String name, @Nullable Map<UUID, SaleResult> results, Map<UUID, Double> prices) {
        busy.remove(uuid);
        if (results == null) {
            return;
        }
        double total = 0;
        for (Map.Entry<UUID, SaleResult> entry : results.entrySet()) {
            if (entry.getValue() == SaleResult.SOLD) {
                total += prices.get(entry.getKey());
            }
        }
        double amount = Math.round(total * 100) / 100.0;
        if (amount > 0) {
            Bukkit.getGlobalRegionScheduler().execute(plugin, () -> {
                if (plugin.economy().deposit(Bukkit.getOfflinePlayer(uuid), amount)) {
                    plugin.getLogger().info(name + " war beim Verkauf schon offline, " + amount + " trotzdem ausgezahlt.");
                } else {
                    plugin.getLogger().severe(name + " war beim Verkauf offline und die Auszahlung von " + amount
                            + " ist fehlgeschlagen. Bitte manuell erstatten.");
                }
            });
        }
    }

    /** Entfernt alle Exemplare mit dieser ID (also auch Kopien) und sagt, wie viele es waren. */
    private int removeFromInventory(Player player, UUID catchId) {
        PlayerInventory inventory = player.getInventory();
        ItemStack[] storage = inventory.getStorageContents();
        int removed = 0;
        for (int i = 0; i < storage.length; i++) {
            if (plugin.items().isFish(storage[i], catchId)) {
                removed += storage[i].getAmount();
                inventory.setItem(i, null);
            }
        }
        ItemStack offHand = inventory.getItemInOffHand();
        if (plugin.items().isFish(offHand, catchId)) {
            removed += offHand.getAmount();
            inventory.setItemInOffHand(null);
        }
        return removed;
    }
}
