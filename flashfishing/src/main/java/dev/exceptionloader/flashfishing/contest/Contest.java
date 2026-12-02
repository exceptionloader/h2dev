package dev.exceptionloader.flashfishing.contest;

import org.jspecify.annotations.Nullable;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

public final class Contest {

    /** reachedAt = wann der aktuelle Punktestand erreicht wurde, entscheidet bei Gleichstand */
    public record Entry(UUID player, String name, double score, int catches, long reachedAt) {
    }

    static final Comparator<Entry> RANKING = Comparator.comparingDouble(Entry::score).reversed()
            .thenComparingLong(Entry::reachedAt);

    // wird vom Datenbank-Thread gesetzt, sobald der Eintrag angelegt ist
    private volatile int id = -1;
    private final long startsAt;
    private final long endsAt;
    private final ContestMode mode;
    private final @Nullable String targetFish;
    private final Map<UUID, Entry> entries = new ConcurrentHashMap<>();

    public Contest(long startsAt, long endsAt, ContestMode mode, @Nullable String targetFish) {
        this.startsAt = startsAt;
        this.endsAt = endsAt;
        this.mode = mode;
        this.targetFish = targetFish;
    }

    /**
     * Wertet einen Fang. Im Punkte-Modus wird addiert, im Arten-Modus zählt nur der größte Fisch.
     */
    public Entry record(UUID player, String name, double value, long now) {
        return entries.compute(player, (uuid, old) -> {
            if (old == null) {
                return new Entry(player, name, value, 1, now);
            }
            return switch (mode) {
                case POINTS -> new Entry(player, name, round(old.score() + value), old.catches() + 1, now);
                case SPECIES -> value > old.score()
                        ? new Entry(player, name, value, old.catches() + 1, now)
                        : new Entry(player, name, old.score(), old.catches() + 1, old.reachedAt());
            };
        });
    }

    public void restore(Entry entry) {
        entries.put(entry.player(), entry);
    }

    public List<Entry> ranking() {
        List<Entry> list = new ArrayList<>(entries.values());
        list.sort(RANKING);
        return list;
    }

    public @Nullable Entry entry(UUID player) {
        return entries.get(player);
    }

    public int participants() {
        return entries.size();
    }

    public int id() {
        return id;
    }

    public void id(int id) {
        this.id = id;
    }

    public long startsAt() {
        return startsAt;
    }

    public long endsAt() {
        return endsAt;
    }

    public ContestMode mode() {
        return mode;
    }

    public @Nullable String targetFish() {
        return targetFish;
    }

    private static double round(double value) {
        return Math.round(value * 10) / 10.0;
    }
}
