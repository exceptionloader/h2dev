package dev.exceptionloader.flashfishing.angler;

import org.junit.jupiter.api.Test;

import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class LevelingTest {

    private final Leveling leveling = new Leveling(50, 40, 1.4, 0.5);

    @Test
    void startsAtLevelOne() {
        Leveling.Progress progress = leveling.progress(0);
        assertEquals(1, progress.level());
        assertEquals(0, progress.xpInLevel());
        assertEquals(40, progress.xpNeeded());
    }

    @Test
    void levelUpExactlyAtThreshold() {
        assertEquals(1, leveling.level(39));
        assertEquals(2, leveling.level(40));
        Leveling.Progress progress = leveling.progress(45);
        assertEquals(2, progress.level());
        assertEquals(5, progress.xpInLevel());
    }

    @Test
    void capsAtMaxLevel() {
        Leveling.Progress progress = leveling.progress(Long.MAX_VALUE / 2);
        assertEquals(50, progress.level());
        assertTrue(progress.maxed());
        assertFalse(leveling.progress(1000).maxed());
    }

    @Test
    void levelsGetMoreExpensive() {
        for (int level = 1; level < 49; level++) {
            assertTrue(leveling.xpToNext(level + 1) > leveling.xpToNext(level));
        }
    }

    @Test
    void bigFishGiveMoreXp() {
        assertEquals(22, leveling.xpFor(22, 0));
        assertEquals(33, leveling.xpFor(22, 1));
    }

    @Test
    void profileTracksBookAndRecords() {
        AnglerProfile profile = new AnglerProfile(UUID.randomUUID(), "Test", 0, 0, Map.of());
        AnglerProfile.CatchUpdate first = profile.addCatch("hecht", 80, 30, 1000, leveling);
        assertTrue(first.newSpecies());
        assertFalse(first.personalRecord());

        AnglerProfile.CatchUpdate smaller = profile.addCatch("hecht", 70, 30, 2000, leveling);
        assertFalse(smaller.newSpecies());
        assertFalse(smaller.personalRecord());
        assertEquals(80, smaller.entry().bestSize());

        AnglerProfile.CatchUpdate bigger = profile.addCatch("hecht", 95.5, 30, 3000, leveling);
        assertTrue(bigger.personalRecord());
        assertEquals(80, bigger.previousBest());
        assertEquals(3, bigger.entry().amount());
        assertEquals(1000, bigger.entry().firstCaught());
        assertEquals(90, profile.xp());

        // 40 XP für Level 2: der zweite Fang (30 -> 60 XP) bringt den Aufstieg
        assertFalse(first.levelUp());
        assertTrue(smaller.levelUp());
        assertFalse(bigger.levelUp());
    }
}
