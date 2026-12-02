package dev.exceptionloader.flashfishing.antifarm;

import org.junit.jupiter.api.Test;

import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class SpotTrackerTest {

    private final SpotTracker.Key spot = new SpotTracker.Key(UUID.randomUUID(), 3, -7);

    @Test
    void depletesAndRecovers() {
        SpotTracker tracker = new SpotTracker();
        for (int i = 0; i < 20; i++) {
            tracker.fish(spot, 0, 0.025, 0.0125);
        }
        assertEquals(0.5, tracker.stock(spot, 0, 0.0125), 1e-9);
        // 20 Minuten später wieder +0,25
        assertEquals(0.75, tracker.stock(spot, 20 * 60_000L, 0.0125), 1e-9);
        assertEquals(1.0, tracker.stock(spot, 10 * 60 * 60_000L, 0.0125), 1e-9);
    }

    @Test
    void afkFarmEmptiesTheSpot() {
        SpotTracker tracker = new SpotTracker();
        long now = 0;
        double before = 1;
        // mit Köder-Verzauberung alle ~8 Sekunden ein Fang
        for (int i = 0; i < 120; i++) {
            before = tracker.fish(spot, now, 0.025, 0.0125);
            now += 8_000;
        }
        assertTrue(before < 0.15, "Bestand nach 16 Minuten AFK: " + before);
    }

    @Test
    void neverBelowZero() {
        SpotTracker tracker = new SpotTracker();
        for (int i = 0; i < 100; i++) {
            tracker.fish(spot, 0, 0.5, 0);
        }
        assertEquals(0, tracker.stock(spot, 0, 0), 1e-9);
    }

    @Test
    void cleanupForgetsRecoveredSpots() {
        SpotTracker tracker = new SpotTracker();
        tracker.fish(spot, 0, 0.1, 0.0125);
        tracker.cleanup(60_000, 0.0125);
        assertEquals(1, tracker.size());
        tracker.cleanup(10 * 60_000, 0.0125);
        assertEquals(0, tracker.size());
    }

    @Test
    void idleCountsOnlyIdenticalStances() {
        IdleTracker idle = new IdleTracker();
        UUID player = UUID.randomUUID();
        UUID world = UUID.randomUUID();
        IdleTracker.Stance stance = new IdleTracker.Stance(world, 10, 64, 10, 90f, 20f);

        assertEquals(0, idle.onCatch(player, stance));
        assertEquals(1, idle.onCatch(player, stance));
        assertEquals(2, idle.onCatch(player, stance));
        // minimal die Maus bewegt
        assertEquals(0, idle.onCatch(player, new IdleTracker.Stance(world, 10, 64, 10, 90.15f, 20f)));
    }
}
