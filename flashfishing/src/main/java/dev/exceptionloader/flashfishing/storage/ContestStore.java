package dev.exceptionloader.flashfishing.storage;

import dev.exceptionloader.flashfishing.contest.Contest;
import dev.exceptionloader.flashfishing.contest.ContestMode;
import org.jspecify.annotations.Nullable;

import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.logging.Logger;

public final class ContestStore {

    /** Stand beim Serverstart: ein evtl. noch offener Wettbewerb und der letzte Starttermin. */
    public record State(@Nullable Contest open, long lastStart, long lastEnd) {
    }

    private final Database db;
    private final Logger logger;
    private final String contests;
    private final String entries;

    public ContestStore(Database db, Logger logger) {
        this.db = db;
        this.logger = logger;
        this.contests = db.table("contests");
        this.entries = db.table("contest_entries");
    }

    public CompletableFuture<State> loadState() {
        return db.query(connection -> {
            long lastStart = 0;
            long lastEnd = 0;
            try (PreparedStatement ps = connection.prepareStatement(
                    "SELECT MAX(starts_at), MAX(CASE WHEN finished = 1 THEN ends_at ELSE 0 END) FROM " + contests);
                 ResultSet rs = ps.executeQuery()) {
                if (rs.next()) {
                    lastStart = rs.getLong(1);
                    lastEnd = rs.getLong(2);
                }
            }

            Contest open = null;
            try (PreparedStatement ps = connection.prepareStatement(
                    "SELECT id, starts_at, ends_at, mode, target_fish FROM " + contests
                            + " WHERE finished = 0 ORDER BY starts_at DESC LIMIT 1");
                 ResultSet rs = ps.executeQuery()) {
                if (rs.next()) {
                    ContestMode mode;
                    try {
                        mode = ContestMode.valueOf(rs.getString("mode"));
                    } catch (IllegalArgumentException e) {
                        mode = ContestMode.POINTS;
                    }
                    open = new Contest(rs.getLong("starts_at"), rs.getLong("ends_at"), mode, rs.getString("target_fish"));
                    open.id(rs.getInt("id"));
                }
            }
            if (open == null) {
                return new State(null, lastStart, lastEnd);
            }

            try (PreparedStatement ps = connection.prepareStatement(
                    "SELECT player_uuid, name, score, catches, reached_at FROM " + entries + " WHERE contest_id = ?")) {
                ps.setInt(1, open.id());
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        open.restore(new Contest.Entry(UUID.fromString(rs.getString("player_uuid")),
                                rs.getString("name"), rs.getDouble("score"), rs.getInt("catches"),
                                rs.getLong("reached_at")));
                    }
                }
            }
            // ältere, nie abgeschlossene Wettbewerbe (Absturz o.ä.) nicht ewig mitschleppen
            try (PreparedStatement ps = connection.prepareStatement(
                    "UPDATE " + contests + " SET finished = 1 WHERE finished = 0 AND id <> ?")) {
                ps.setInt(1, open.id());
                ps.executeUpdate();
            }
            return new State(open, lastStart, lastEnd);
        });
    }

    public void create(Contest contest) {
        db.write("neuer Wettbewerb", connection -> {
            try (PreparedStatement ps = connection.prepareStatement(
                    "INSERT INTO " + contests + " (starts_at, ends_at, mode, target_fish) VALUES (?, ?, ?, ?) "
                            + "ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)",
                    Statement.RETURN_GENERATED_KEYS)) {
                ps.setLong(1, contest.startsAt());
                ps.setLong(2, contest.endsAt());
                ps.setString(3, contest.mode().name());
                ps.setString(4, contest.targetFish());
                ps.executeUpdate();
                try (ResultSet keys = ps.getGeneratedKeys()) {
                    if (keys.next()) {
                        // direkt hier setzen: alle späteren Schreibvorgänge laufen auf diesem Thread danach
                        contest.id(keys.getInt(1));
                    }
                }
            }
        });
    }

    public void saveEntry(Contest contest, Contest.Entry entry) {
        db.write("Wettbewerbs-Eintrag", connection -> {
            if (contest.id() < 0) {
                logger.warning("Wettbewerb hat noch keine ID, Eintrag von " + entry.name() + " wird nicht gespeichert");
                return;
            }
            try (PreparedStatement ps = connection.prepareStatement(
                    "INSERT INTO " + entries + " (contest_id, player_uuid, name, score, catches, reached_at) "
                            + "VALUES (?, ?, ?, ?, ?, ?) "
                            + "ON DUPLICATE KEY UPDATE name = ?, score = ?, catches = ?, reached_at = ?")) {
                ps.setInt(1, contest.id());
                ps.setString(2, entry.player().toString());
                ps.setString(3, entry.name());
                ps.setDouble(4, entry.score());
                ps.setInt(5, entry.catches());
                ps.setLong(6, entry.reachedAt());
                ps.setString(7, entry.name());
                ps.setDouble(8, entry.score());
                ps.setInt(9, entry.catches());
                ps.setLong(10, entry.reachedAt());
                ps.executeUpdate();
            }
        });
    }

    /**
     * Markiert den Wettbewerb als abgeschlossen. Erst wenn das geklappt hat, darf ausgezahlt werden.
     * Hat er keine ID (DB war schon beim Start weg), gibt es auch nichts, das doppelt ausgewertet werden könnte.
     */
    public CompletableFuture<Void> finish(Contest contest, List<Contest.Entry> ranking, long endedAt) {
        return db.execute(connection -> {
            if (contest.id() < 0) {
                logger.warning("Wettbewerb ohne Datenbank-Eintrag beendet, Ergebnis wird nicht gespeichert");
                return;
            }
            Database.transaction(connection, () -> {
                try (PreparedStatement ps = connection.prepareStatement(
                        "UPDATE " + entries + " SET place = ? WHERE contest_id = ? AND player_uuid = ?")) {
                    int place = 1;
                    for (Contest.Entry entry : ranking) {
                        ps.setInt(1, place++);
                        ps.setInt(2, contest.id());
                        ps.setString(3, entry.player().toString());
                        ps.addBatch();
                    }
                    ps.executeBatch();
                }
                try (PreparedStatement ps = connection.prepareStatement(
                        "UPDATE " + contests + " SET finished = 1, ends_at = ? WHERE id = ?")) {
                    ps.setLong(1, endedAt);
                    ps.setInt(2, contest.id());
                    ps.executeUpdate();
                }
            });
        });
    }
}
