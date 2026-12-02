package dev.exceptionloader.flashfishing.angler;

import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

/**
 * Angeldaten eines Spielers, solange er online ist. Geändert wird fast nur vom Region-Thread
 * des Spielers, gelesen aber auch von anderswo (Menüs, Wettbewerb), deshalb synchronized.
 */
public final class AnglerProfile {

    private final UUID uuid;
    private volatile String name;
    private long xp;
    private int catches;
    private final Map<String, BookEntry> book;

    public AnglerProfile(UUID uuid, String name, long xp, int catches, Map<String, BookEntry> book) {
        this.uuid = uuid;
        this.name = name;
        this.xp = xp;
        this.catches = catches;
        this.book = new HashMap<>(book);
    }

    /** Was sich durch einen Fang geändert hat. {@code previousBest} ist -1 bei einer neuen Art. */
    public record CatchUpdate(int oldLevel, int newLevel, double previousBest, BookEntry entry, Snapshot snapshot) {

        public boolean newSpecies() {
            return previousBest < 0;
        }

        public boolean personalRecord() {
            return previousBest >= 0 && entry.bestSize() > previousBest;
        }

        public boolean levelUp() {
            return newLevel > oldLevel;
        }
    }

    public record Snapshot(UUID uuid, String name, long xp, int catches) {
    }

    public synchronized CatchUpdate addCatch(String fishId, double size, long gainedXp, long now, Leveling leveling) {
        int oldLevel = leveling.level(xp);
        xp += gainedXp;
        catches++;

        BookEntry old = book.get(fishId);
        BookEntry updated = old == null
                ? new BookEntry(fishId, 1, size, now)
                : new BookEntry(fishId, old.amount() + 1, Math.max(old.bestSize(), size), old.firstCaught());
        book.put(fishId, updated);

        return new CatchUpdate(oldLevel, leveling.level(xp), old == null ? -1 : old.bestSize(), updated, snapshot());
    }

    /** Für Funde: nur XP, kein Fischbuch. Gibt das alte Level zurück. */
    public synchronized int addXp(long gainedXp, Leveling leveling) {
        int oldLevel = leveling.level(xp);
        xp += gainedXp;
        return oldLevel;
    }

    public synchronized Snapshot snapshot() {
        return new Snapshot(uuid, name, xp, catches);
    }

    public synchronized long xp() {
        return xp;
    }

    public synchronized int catches() {
        return catches;
    }

    public synchronized Map<String, BookEntry> book() {
        return Collections.unmodifiableMap(new HashMap<>(book));
    }

    public synchronized BookEntry entry(String fishId) {
        return book.get(fishId);
    }

    public UUID uuid() {
        return uuid;
    }

    public String name() {
        return name;
    }

    public void name(String name) {
        this.name = name;
    }
}
