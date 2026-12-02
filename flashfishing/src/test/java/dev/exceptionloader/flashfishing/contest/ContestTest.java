package dev.exceptionloader.flashfishing.contest;

import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ContestTest {

    private final UUID alex = UUID.randomUUID();
    private final UUID sam = UUID.randomUUID();

    @Test
    void pointsAddUp() {
        Contest contest = new Contest(0, 1000, ContestMode.POINTS, null);
        contest.record(alex, "Alex", 1.5, 10);
        contest.record(alex, "Alex", 8.2, 20);
        Contest.Entry entry = contest.record(alex, "Alex", 0.6, 30);

        assertEquals(10.3, entry.score(), 1e-9);
        assertEquals(3, entry.catches());
    }

    @Test
    void speciesOnlyCountsTheBiggest() {
        Contest contest = new Contest(0, 1000, ContestMode.SPECIES, "hecht");
        contest.record(alex, "Alex", 90, 10);
        Contest.Entry entry = contest.record(alex, "Alex", 60, 20);

        assertEquals(90, entry.score());
        assertEquals(10, entry.reachedAt());
        assertEquals(2, entry.catches());
    }

    @Test
    void tieGoesToWhoeverWasFirst() {
        Contest contest = new Contest(0, 1000, ContestMode.SPECIES, "hecht");
        contest.record(sam, "Sam", 101.5, 50);
        contest.record(alex, "Alex", 101.5, 40);

        List<Contest.Entry> ranking = contest.ranking();
        assertEquals("Alex", ranking.get(0).name());
        assertEquals("Sam", ranking.get(1).name());
    }
}
