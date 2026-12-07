package dev.exceptionloader.flashfishing.storage;

import dev.exceptionloader.flashfishing.angler.AnglerProfile;
import dev.exceptionloader.flashfishing.angler.BookEntry;
import dev.exceptionloader.flashfishing.config.Settings;
import dev.exceptionloader.flashfishing.contest.Contest;
import dev.exceptionloader.flashfishing.contest.ContestMode;
import dev.exceptionloader.flashfishing.fish.FishData;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

import java.sql.Statement;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.logging.Logger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Läuft nur mit echter MariaDB/MySQL, z.B.
 * FF_TEST_DB="localhost;3306;flash_test;flash;passwort" mvn test
 */
@EnabledIfEnvironmentVariable(named = "FF_TEST_DB", matches = ".+")
class StorageIntegrationTest {

    private static Database db;
    private static AnglerStore anglers;
    private static ContestStore contests;

    @BeforeAll
    static void connect() {
        String[] p = System.getenv("FF_TEST_DB").split(";", -1);
        db = new Database(new Settings.DatabaseSettings(p[0], Integer.parseInt(p[1]), p[2], p[3], p[4], "fft_", Map.of()),
                Logger.getLogger("test"));
        db.execute(connection -> {
            try (Statement st = connection.createStatement()) {
                st.executeUpdate("DROP TABLE IF EXISTS fft_players, fft_fishbook, fft_catches, fft_contests, fft_contest_entries");
            }
        }).join();
        db.createTables();
        anglers = new AnglerStore(db);
        contests = new ContestStore(db, Logger.getLogger("test"));
    }

    @AfterAll
    static void close() {
        db.close();
    }

    private static FishData fish(UUID angler, String id, double size) {
        return new FishData(UUID.randomUUID(), id, size, angler, "Tester", 1_000);
    }

    @Test
    void copyOfASoldFishBringsNothing() {
        UUID player = UUID.randomUUID();
        FishData pike = fish(player, "hecht", 88.4);
        anglers.saveCatch(new AnglerStore.CatchRecord(pike.catchId(), player, "hecht", 88.4, 1_000),
                new AnglerProfile.Snapshot(player, "Tester", 30, 1), new BookEntry("hecht", 1, 88.4, 1_000));

        Map<UUID, AnglerStore.SaleResult> first = anglers.sell(List.of(pike), player, 2_000).join();
        Map<UUID, AnglerStore.SaleResult> second = anglers.sell(List.of(pike), UUID.randomUUID(), 3_000).join();

        assertEquals(AnglerStore.SaleResult.SOLD, first.get(pike.catchId()));
        assertEquals(AnglerStore.SaleResult.ALREADY_SOLD, second.get(pike.catchId()));
    }

    @Test
    void fishMissingInDatabaseIsRegisteredOnceOnSale() {
        UUID player = UUID.randomUUID();
        FishData unknown = fish(player, "barsch", 20.0);

        assertEquals(AnglerStore.SaleResult.SOLD, anglers.sell(List.of(unknown), player, 2_000).join().get(unknown.catchId()));
        assertEquals(AnglerStore.SaleResult.ALREADY_SOLD, anglers.sell(List.of(unknown), player, 3_000).join().get(unknown.catchId()));
    }

    @Test
    void profileSurvivesARoundTrip() {
        UUID player = UUID.randomUUID();
        anglers.load(player, "Tester").join();
        anglers.saveCatch(new AnglerStore.CatchRecord(UUID.randomUUID(), player, "forelle", 41.2, 5_000),
                new AnglerProfile.Snapshot(player, "Tester", 120, 7), new BookEntry("forelle", 3, 41.2, 4_000));

        AnglerProfile loaded = anglers.load(player, "Tester").join();
        assertEquals(120, loaded.xp());
        assertEquals(7, loaded.catches());
        BookEntry entry = loaded.entry("forelle");
        assertNotNull(entry);
        assertEquals(3, entry.amount());
        assertEquals(41.2, entry.bestSize(), 1e-9);
        assertEquals(4_000, entry.firstCaught());
    }

    @Test
    void finishedContestIsNotOpenAnymore() {
        long start = 1_800_000_000_000L;
        Contest contest = new Contest(start, start + 1_800_000, ContestMode.POINTS, null);
        contests.create(contest);
        UUID player = UUID.randomUUID();
        contests.saveEntry(contest, contest.record(player, "Tester", 12.5, start + 10));

        ContestStore.State running = contests.loadState().join();
        Contest loaded = running.open().stream().filter(c -> c.id() == contest.id()).findFirst().orElseThrow();
        assertEquals(12.5, loaded.entry(player).score(), 1e-9);

        contests.finish(contest, contest.ranking(), start + 1_000_000).join();
        ContestStore.State after = contests.loadState().join();
        assertTrue(after.open().stream().noneMatch(c -> c.id() == contest.id()));
        assertTrue(after.lastEnd() >= start + 1_000_000);
        assertTrue(after.lastStart() >= start);
    }

    @Test
    void olderOpenContestIsNotClosedSilently() {
        // ein älterer Wettbewerb, dessen Abschluss nie gespeichert wurde, darf beim Laden nicht verschwinden
        long start = 1_900_000_000_000L;
        Contest older = new Contest(start, start + 600_000, ContestMode.POINTS, null);
        Contest newer = new Contest(start + 3_600_000, start + 4_200_000, ContestMode.SPECIES, "hecht");
        contests.create(older);
        contests.create(newer);

        List<Integer> open = contests.loadState().join().open().stream().map(Contest::id).toList();
        assertTrue(open.contains(older.id()));
        assertTrue(open.contains(newer.id()));
        assertTrue(open.indexOf(older.id()) < open.indexOf(newer.id()));

        contests.finish(older, List.of(), start + 600_000).join();
        contests.finish(newer, List.of(), start + 4_200_000).join();
    }
}
