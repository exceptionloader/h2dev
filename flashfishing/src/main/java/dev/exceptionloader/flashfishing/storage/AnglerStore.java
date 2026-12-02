package dev.exceptionloader.flashfishing.storage;

import dev.exceptionloader.flashfishing.angler.AnglerProfile;
import dev.exceptionloader.flashfishing.angler.BookEntry;
import dev.exceptionloader.flashfishing.fish.FishData;
import org.jspecify.annotations.Nullable;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

public final class AnglerStore {

    public record CatchRecord(UUID id, UUID player, String fishId, double size, long caughtAt) {
    }

    public record TopEntry(String name, long xp, int catches) {
    }

    public record RecordHolder(String fishId, double size, UUID holder, String name) {
    }

    public enum SaleResult { SOLD, ALREADY_SOLD }

    private final Database db;
    private final String players;
    private final String fishbook;
    private final String catches;

    public AnglerStore(Database db) {
        this.db = db;
        this.players = db.table("players");
        this.fishbook = db.table("fishbook");
        this.catches = db.table("catches");
    }

    public CompletableFuture<AnglerProfile> load(UUID uuid, String name) {
        return db.query(connection -> {
            String id = uuid.toString();
            try (PreparedStatement ps = connection.prepareStatement(
                    "INSERT INTO " + players + " (uuid, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = ?")) {
                ps.setString(1, id);
                ps.setString(2, name);
                ps.setString(3, name);
                ps.executeUpdate();
            }

            long xp = 0;
            int catchCount = 0;
            try (PreparedStatement ps = connection.prepareStatement(
                    "SELECT xp, catches FROM " + players + " WHERE uuid = ?")) {
                ps.setString(1, id);
                try (ResultSet rs = ps.executeQuery()) {
                    if (rs.next()) {
                        xp = rs.getLong("xp");
                        catchCount = rs.getInt("catches");
                    }
                }
            }

            Map<String, BookEntry> book = new HashMap<>();
            try (PreparedStatement ps = connection.prepareStatement(
                    "SELECT fish_id, amount, best_size, first_caught FROM " + fishbook + " WHERE player_uuid = ?")) {
                ps.setString(1, id);
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        String fishId = rs.getString("fish_id");
                        book.put(fishId, new BookEntry(fishId, rs.getInt("amount"),
                                rs.getDouble("best_size"), rs.getLong("first_caught")));
                    }
                }
            }
            return new AnglerProfile(uuid, name, xp, catchCount, book);
        });
    }

    /**
     * Fang, Spielerwerte und Fischbuch in einem Rutsch. Spieler und Fischbuch werden mit absoluten
     * Werten geschrieben, ein verlorener Schreibvorgang heilt sich also beim nächsten Fang von selbst.
     */
    public void saveCatch(CatchRecord record, AnglerProfile.Snapshot profile, BookEntry entry) {
        db.write("Fang " + record.id(), connection -> Database.transaction(connection, () -> {
            insertCatch(connection, record, null);
            upsertPlayer(connection, profile);
            try (PreparedStatement ps = connection.prepareStatement(
                    "INSERT INTO " + fishbook + " (player_uuid, fish_id, amount, best_size, first_caught) "
                            + "VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE amount = ?, best_size = ?")) {
                ps.setString(1, profile.uuid().toString());
                ps.setString(2, entry.fishId());
                ps.setInt(3, entry.amount());
                ps.setDouble(4, entry.bestSize());
                ps.setLong(5, entry.firstCaught());
                ps.setInt(6, entry.amount());
                ps.setDouble(7, entry.bestSize());
                ps.executeUpdate();
            }
        }));
    }

    public void saveProfile(AnglerProfile.Snapshot profile) {
        db.write("Spieler " + profile.name(), connection -> upsertPlayer(connection, profile));
    }

    /** Für /angeln admin give: der Fisch landet nur in der Verkaufsliste, nicht im Fischbuch. */
    public CompletableFuture<Void> registerCatch(CatchRecord record) {
        return db.execute(connection -> insertCatch(connection, record, null));
    }

    /**
     * Markiert Fische als verkauft. Was schon verkauft ist, kommt als ALREADY_SOLD zurück, das ist dann
     * ein Duplikat. Fehlt ein Fisch ganz in der Datenbank (z.B. weil sie beim Fang kurz weg war),
     * wird er hier nachgetragen.
     */
    public CompletableFuture<Map<UUID, SaleResult>> sell(List<FishData> fish, UUID seller, long now) {
        return db.query(connection -> {
            Map<UUID, SaleResult> results = new LinkedHashMap<>();
            Database.transaction(connection, () -> {
                for (FishData data : fish) {
                    results.put(data.catchId(), sellOne(connection, data, seller, now));
                }
            });
            return results;
        });
    }

    private SaleResult sellOne(Connection connection, FishData data, UUID seller, long now) throws SQLException {
        try (PreparedStatement ps = connection.prepareStatement(
                "UPDATE " + catches + " SET sold_at = ?, sold_by = ? WHERE id = ? AND sold_at IS NULL")) {
            ps.setLong(1, now);
            ps.setString(2, seller.toString());
            ps.setString(3, data.catchId().toString());
            if (ps.executeUpdate() == 1) {
                return SaleResult.SOLD;
            }
        }
        try (PreparedStatement ps = connection.prepareStatement("SELECT 1 FROM " + catches + " WHERE id = ?")) {
            ps.setString(1, data.catchId().toString());
            try (ResultSet rs = ps.executeQuery()) {
                if (rs.next()) {
                    return SaleResult.ALREADY_SOLD;
                }
            }
        }
        CatchRecord late = new CatchRecord(data.catchId(), data.anglerId(), data.fishId(), data.size(), data.caughtAt());
        insertCatch(connection, late, new Sold(now, seller));
        return SaleResult.SOLD;
    }

    public CompletableFuture<List<TopEntry>> top(int limit) {
        return db.query(connection -> {
            List<TopEntry> top = new ArrayList<>();
            try (PreparedStatement ps = connection.prepareStatement(
                    "SELECT name, xp, catches FROM " + players + " WHERE catches > 0 ORDER BY xp DESC, catches DESC LIMIT ?")) {
                ps.setInt(1, limit);
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        top.add(new TopEntry(rs.getString("name"), rs.getLong("xp"), rs.getInt("catches")));
                    }
                }
            }
            return top;
        });
    }

    public CompletableFuture<Map<String, RecordHolder>> records() {
        return db.query(connection -> {
            Map<String, RecordHolder> records = new HashMap<>();
            String sql = "SELECT b.fish_id, b.best_size, b.player_uuid, p.name FROM " + fishbook + " b "
                    + "JOIN " + players + " p ON p.uuid = b.player_uuid "
                    + "WHERE b.best_size = (SELECT MAX(x.best_size) FROM " + fishbook + " x WHERE x.fish_id = b.fish_id) "
                    + "ORDER BY b.first_caught";
            try (PreparedStatement ps = connection.prepareStatement(sql);
                 ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String fishId = rs.getString("fish_id");
                    records.putIfAbsent(fishId, new RecordHolder(fishId, rs.getDouble("best_size"),
                            UUID.fromString(rs.getString("player_uuid")), rs.getString("name")));
                }
            }
            return records;
        });
    }

    private record Sold(long at, UUID by) {
    }

    private void insertCatch(Connection connection, CatchRecord record, @Nullable Sold sold) throws SQLException {
        try (PreparedStatement ps = connection.prepareStatement(
                "INSERT INTO " + catches + " (id, player_uuid, fish_id, size, caught_at, sold_at, sold_by) "
                        + "VALUES (?, ?, ?, ?, ?, ?, ?)")) {
            ps.setString(1, record.id().toString());
            ps.setString(2, record.player().toString());
            ps.setString(3, record.fishId());
            ps.setDouble(4, record.size());
            ps.setLong(5, record.caughtAt());
            if (sold == null) {
                ps.setNull(6, Types.BIGINT);
                ps.setNull(7, Types.CHAR);
            } else {
                ps.setLong(6, sold.at());
                ps.setString(7, sold.by().toString());
            }
            ps.executeUpdate();
        }
    }

    private void upsertPlayer(Connection connection, AnglerProfile.Snapshot profile) throws SQLException {
        try (PreparedStatement ps = connection.prepareStatement(
                "INSERT INTO " + players + " (uuid, name, xp, catches) VALUES (?, ?, ?, ?) "
                        + "ON DUPLICATE KEY UPDATE name = ?, xp = ?, catches = ?")) {
            ps.setString(1, profile.uuid().toString());
            ps.setString(2, profile.name());
            ps.setLong(3, profile.xp());
            ps.setInt(4, profile.catches());
            ps.setString(5, profile.name());
            ps.setLong(6, profile.xp());
            ps.setInt(7, profile.catches());
            ps.executeUpdate();
        }
    }
}
