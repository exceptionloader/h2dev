package dev.exceptionloader.flashfishing.antifarm;

import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Fischbestand pro Chunk. Jeder Fang zieht etwas ab, mit der Zeit erholt sich der Bestand wieder.
 * Wer stundenlang an derselben Stelle angelt (oder eine AFK-Farm baut), fischt sie leer.
 */
public final class SpotTracker {

    public record Key(UUID world, int chunkX, int chunkZ) {
    }

    private record Spot(double stock, long updatedAt) {
    }

    private final Map<Key, Spot> spots = new ConcurrentHashMap<>();

    /** Aktueller Bestand zwischen 0 und 1, ohne etwas abzuziehen. */
    public double stock(Key key, long now, double recoveryPerMinute) {
        Spot spot = spots.get(key);
        return spot == null ? 1.0 : recovered(spot, now, recoveryPerMinute);
    }

    /** Zieht einen Fang ab und gibt den Bestand <b>vor</b> dem Fang zurück. */
    public double fish(Key key, long now, double depletion, double recoveryPerMinute) {
        double[] before = new double[1];
        spots.compute(key, (k, spot) -> {
            double stock = spot == null ? 1.0 : recovered(spot, now, recoveryPerMinute);
            before[0] = stock;
            return new Spot(Math.max(0, stock - depletion), now);
        });
        return before[0];
    }

    /** Erholte Stellen vergessen, damit die Map nicht endlos wächst. */
    public void cleanup(long now, double recoveryPerMinute) {
        spots.entrySet().removeIf(entry -> recovered(entry.getValue(), now, recoveryPerMinute) >= 1.0);
    }

    int size() {
        return spots.size();
    }

    private static double recovered(Spot spot, long now, double recoveryPerMinute) {
        double minutes = Math.max(0, now - spot.updatedAt()) / 60_000.0;
        return Math.min(1.0, spot.stock() + minutes * recoveryPerMinute);
    }
}
