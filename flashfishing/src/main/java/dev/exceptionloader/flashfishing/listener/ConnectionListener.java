package dev.exceptionloader.flashfishing.listener;

import dev.exceptionloader.flashfishing.FlashFishing;
import dev.exceptionloader.flashfishing.angler.AnglerProfile;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.AsyncPlayerPreLoginEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;

import java.util.UUID;

public final class ConnectionListener implements Listener {

    private final FlashFishing plugin;

    public ConnectionListener(FlashFishing plugin) {
        this.plugin = plugin;
    }

    // läuft nicht auf einem Region-Thread, hier darf man auf die Datenbank warten
    @EventHandler(priority = EventPriority.MONITOR)
    public void onPreLogin(AsyncPlayerPreLoginEvent event) {
        if (event.getLoginResult() == AsyncPlayerPreLoginEvent.Result.ALLOWED) {
            plugin.profiles().loadBlocking(event.getUniqueId(), event.getName());
        }
    }

    @EventHandler
    public void onJoin(PlayerJoinEvent event) {
        Player player = event.getPlayer();
        AnglerProfile profile = plugin.profiles().get(player.getUniqueId());
        if (profile == null) {
            plugin.profiles().load(player.getUniqueId(), player.getName());
        } else {
            profile.name(player.getName());
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onQuit(PlayerQuitEvent event) {
        UUID uuid = event.getPlayer().getUniqueId();
        plugin.profiles().unload(uuid);
        plugin.antiFarm().forget(uuid);
        plugin.contests().forget(uuid);
    }
}
