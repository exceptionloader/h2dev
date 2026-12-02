package dev.exceptionloader.flashfishing.antifarm;

import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Zählt, wie viele Fänge ein Spieler hintereinander gemacht hat, ohne sich auch nur minimal zu
 * bewegen. Selbst wer konzentriert angelt, wackelt irgendwann mit der Maus, ein Autoclicker nicht.
 */
public final class IdleTracker {

    public record Stance(UUID world, int x, int y, int z, float yaw, float pitch) {
    }

    private record State(Stance stance, int still) {
    }

    private final Map<UUID, State> states = new ConcurrentHashMap<>();

    /** @return Anzahl der Fänge in Folge ohne Bewegung (0 = hat sich seit dem letzten Fang bewegt) */
    public int onCatch(UUID player, Stance stance) {
        State state = states.compute(player, (uuid, old) -> {
            if (old == null || !old.stance().equals(stance)) {
                return new State(stance, 0);
            }
            return new State(stance, old.still() + 1);
        });
        return state.still();
    }

    public void forget(UUID player) {
        states.remove(player);
    }
}
