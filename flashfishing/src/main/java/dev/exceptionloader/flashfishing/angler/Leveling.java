package dev.exceptionloader.flashfishing.angler;

/**
 * Level werden nicht gespeichert, sondern immer aus der Gesamt-XP berechnet.
 * So passt alles auch dann noch, wenn jemand die Kurve in der Config ändert.
 */
public final class Leveling {

    private final int maxLevel;
    private final double base;
    private final double exponent;
    private final double sizeXpBonus;

    public Leveling(int maxLevel, double base, double exponent, double sizeXpBonus) {
        this.maxLevel = maxLevel;
        this.base = base;
        this.exponent = exponent;
        this.sizeXpBonus = sizeXpBonus;
    }

    public record Progress(int level, long xpInLevel, long xpNeeded, boolean maxed) {
    }

    public int maxLevel() {
        return maxLevel;
    }

    /** XP, die man auf {@code level} braucht, um ein Level aufzusteigen. */
    public long xpToNext(int level) {
        return Math.max(1, Math.round(base * Math.pow(level, exponent)));
    }

    public Progress progress(long totalXp) {
        int level = 1;
        long rest = Math.max(0, totalXp);
        while (level < maxLevel) {
            long needed = xpToNext(level);
            if (rest < needed) {
                return new Progress(level, rest, needed, false);
            }
            rest -= needed;
            level++;
        }
        return new Progress(maxLevel, 0, 0, true);
    }

    public int level(long totalXp) {
        return progress(totalXp).level();
    }

    public long xpFor(int baseXp, double relativeSize) {
        return Math.round(baseXp * (1 + sizeXpBonus * relativeSize));
    }
}
