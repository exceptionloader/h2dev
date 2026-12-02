package dev.exceptionloader.flashfishing.menu;

import net.kyori.adventure.text.Component;
import org.bukkit.Bukkit;
import org.bukkit.entity.Player;
import org.bukkit.event.inventory.InventoryClickEvent;
import org.bukkit.inventory.Inventory;
import org.bukkit.inventory.InventoryHolder;
import org.bukkit.inventory.ItemStack;
import org.bukkit.plugin.Plugin;
import org.jspecify.annotations.Nullable;

import java.util.HashMap;
import java.util.Map;
import java.util.function.Consumer;

public abstract class Menu implements InventoryHolder {

    protected final Plugin plugin;
    protected final Player viewer;
    private final Inventory inventory;
    private final Map<Integer, Consumer<InventoryClickEvent>> actions = new HashMap<>();

    protected Menu(Plugin plugin, Player viewer, int rows, Component title) {
        this.plugin = plugin;
        this.viewer = viewer;
        this.inventory = Bukkit.createInventory(this, rows * 9, title);
    }

    protected void set(int slot, ItemStack item) {
        set(slot, item, null);
    }

    protected void set(int slot, ItemStack item, @Nullable Consumer<InventoryClickEvent> action) {
        inventory.setItem(slot, item);
        if (action != null) {
            actions.put(slot, action);
        } else {
            actions.remove(slot);
        }
    }

    protected void clear() {
        inventory.clear();
        actions.clear();
    }

    public void click(InventoryClickEvent event) {
        Consumer<InventoryClickEvent> action = actions.get(event.getRawSlot());
        if (action != null) {
            action.accept(event);
        }
    }

    public void open() {
        viewer.openInventory(inventory);
    }

    public boolean isOpen() {
        return viewer.isOnline() && viewer.getOpenInventory().getTopInventory().getHolder(false) == this;
    }

    /**
     * Inventare im Klick-Event zu öffnen oder zu schließen ist laut Bukkit keine gute Idee,
     * also einen Tick später auf dem Thread des Spielers.
     */
    protected void later(Runnable task) {
        viewer.getScheduler().run(plugin, scheduled -> task.run(), null);
    }

    @Override
    public Inventory getInventory() {
        return inventory;
    }
}
