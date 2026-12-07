package dev.exceptionloader.flashfishing.angler;

import dev.exceptionloader.flashfishing.storage.AnglerStore;
import dev.exceptionloader.flashfishing.storage.Database;
import org.bukkit.Bukkit;
import org.jspecify.annotations.Nullable;

import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.logging.Logger;

public final class ProfileCache {

    private final Map<UUID, AnglerProfile> profiles = new ConcurrentHashMap<>();
    private final Set<UUID> loading = ConcurrentHashMap.newKeySet();
    private final AnglerStore store;
    private final Logger logger;

    public ProfileCache(AnglerStore store, Logger logger) {
        this.store = store;
        this.logger = logger;
    }

    public @Nullable AnglerProfile get(UUID uuid) {
        return profiles.get(uuid);
    }

    /**
     * Lädt im AsyncPlayerPreLoginEvent, also bevor der Spieler überhaupt auf dem Server ist.
     * Wenn die Datenbank hängt, lassen wir ihn trotzdem rein und versuchen es beim Join nochmal.
     */
    public void loadBlocking(UUID uuid, String name) {
        try {
            profiles.put(uuid, store.load(uuid, name).get(5, TimeUnit.SECONDS));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (Exception e) {
            logger.warning("Angeldaten von " + name + " konnten beim Login nicht geladen werden: " + Database.rootMessage(e));
        }
    }

    public void load(UUID uuid, String name) {
        // pro Spieler nur ein Ladevorgang gleichzeitig, sonst könnte ein älterer Stand einen neueren überschreiben
        if (profiles.containsKey(uuid) || !loading.add(uuid)) {
            return;
        }
        store.load(uuid, name).whenComplete((profile, error) -> {
            loading.remove(uuid);
            if (error != null) {
                logger.warning("Angeldaten von " + name + " konnten nicht geladen werden: " + Database.rootMessage(error));
                return;
            }
            // in der Zwischenzeit wieder gegangen? dann nicht im Speicher liegen lassen
            if (Bukkit.getPlayer(uuid) != null) {
                profiles.putIfAbsent(uuid, profile);
            }
        });
    }

    public void unload(UUID uuid) {
        profiles.remove(uuid);
    }

    /** Räumt Profile von Spielern auf, deren Login nach dem Laden doch noch abgebrochen wurde. */
    public void removeOffline() {
        profiles.keySet().removeIf(uuid -> Bukkit.getPlayer(uuid) == null);
    }
}
