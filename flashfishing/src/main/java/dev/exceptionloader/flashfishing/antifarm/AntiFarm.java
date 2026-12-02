package dev.exceptionloader.flashfishing.antifarm;

import dev.exceptionloader.flashfishing.config.Messages;
import dev.exceptionloader.flashfishing.config.Settings;
import org.bukkit.Location;
import org.bukkit.entity.FishHook;
import org.bukkit.entity.Player;

import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;

/**
 * Drei einfache Regeln gegen AFK-Farmen:
 * kleines Becken statt offenes Wasser, keinerlei Bewegung über mehrere Fänge, leergefischte Stelle.
 * Einzeln wären sie leicht zu umgehen, zusammen lohnt sich eine Farm nicht mehr.
 */
public final class AntiFarm {

    public enum Reason { NONE, SMALL_WATER, IDLE, SPOT_EMPTY, SPOT_REDUCED }

    public record Verdict(CatchQuality quality, Reason reason) {
        static final Verdict OK = new Verdict(CatchQuality.FULL, Reason.NONE);
    }

    private final SpotTracker spots = new SpotTracker();
    private final IdleTracker idle = new IdleTracker();
    private final Map<UUID, Reason> lastWarning = new ConcurrentHashMap<>();
    private final Supplier<Settings> settings;

    public AntiFarm(Supplier<Settings> settings) {
        this.settings = settings;
    }

    public Verdict check(Player player, FishHook hook, long now) {
        Settings.AntiFarmSettings s = settings.get().antiFarm();
        Location location = player.getLocation();

        // der Bestand sinkt bei jedem Fang, auch bei denen, die sowieso nichts wert sind
        double stock = spots.fish(spotOf(location), now, s.depletion(), s.recoveryPerMinute());
        int still = idle.onCatch(player.getUniqueId(), new IdleTracker.Stance(
                location.getWorld().getUID(),
                location.getBlockX(), location.getBlockY(), location.getBlockZ(),
                location.getYaw(), location.getPitch()));

        if (s.requireOpenWater() && !OpenWater.check(hook)) {
            return new Verdict(CatchQuality.POOR, Reason.SMALL_WATER);
        }
        if (s.idleCatches() > 0 && still >= s.idleCatches()) {
            return new Verdict(CatchQuality.POOR, Reason.IDLE);
        }
        if (stock < s.emptyBelow()) {
            return new Verdict(CatchQuality.POOR, Reason.SPOT_EMPTY);
        }
        if (stock < s.reducedBelow()) {
            return new Verdict(CatchQuality.REDUCED, Reason.SPOT_REDUCED);
        }
        return Verdict.OK;
    }

    /** An leergefischten Stellen dauert es länger, bis was beißt. */
    public void onCast(Player player, FishHook hook, long now) {
        Settings.AntiFarmSettings s = settings.get().antiFarm();
        double stock = spots.stock(spotOf(player.getLocation()), now, s.recoveryPerMinute());
        if (stock < s.emptyBelow() && s.waitMultiplier() > 1) {
            int min = (int) Math.round(hook.getMinWaitTime() * s.waitMultiplier());
            int max = (int) Math.round(hook.getMaxWaitTime() * s.waitMultiplier());
            hook.setWaitTime(min, Math.max(min, max));
        }
    }

    /** Sagt dem Spieler Bescheid, warum er gerade nur Kram fängt. Nur wenn sich der Grund ändert. */
    public void warn(Player player, Reason reason, Messages messages) {
        Reason previous = lastWarning.put(player.getUniqueId(), reason);
        if (reason == previous || reason == Reason.NONE) {
            return;
        }
        String key = switch (reason) {
            case SMALL_WATER -> "farm.small-water";
            case IDLE -> "farm.idle";
            case SPOT_EMPTY -> "farm.spot-empty";
            case SPOT_REDUCED -> "farm.spot-reduced";
            case NONE -> throw new IllegalStateException();
        };
        messages.send(player, key);
    }

    public void cleanup(long now) {
        spots.cleanup(now, settings.get().antiFarm().recoveryPerMinute());
    }

    public void forget(UUID player) {
        idle.forget(player);
        lastWarning.remove(player);
    }

    private static SpotTracker.Key spotOf(Location location) {
        return new SpotTracker.Key(location.getWorld().getUID(), location.getBlockX() >> 4, location.getBlockZ() >> 4);
    }
}
