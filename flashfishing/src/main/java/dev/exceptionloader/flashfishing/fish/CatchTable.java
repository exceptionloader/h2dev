package dev.exceptionloader.flashfishing.fish;

import java.util.Collection;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;
import java.util.function.ToDoubleFunction;
import java.util.random.RandomGenerator;

/**
 * Das eigentliche Würfeln. Absichtlich ohne Bukkit, damit man es testen kann.
 */
public final class CatchTable {

    private CatchTable() {
    }

    /**
     * Gewichte pro Seltenheit für den aktuellen Wurf. Seltenheiten, von denen gerade kein Fisch
     * beißen kann (Biom, Uhrzeit, Wetter), fallen raus, statt auf eine andere Stufe auszuweichen.
     */
    public static Map<Rarity, Double> weights(Map<Rarity, RarityConfig> config,
                                              Collection<FishType> available,
                                              int level,
                                              double rareMultiplier,
                                              Rarity cap) {
        Map<Rarity, Double> weights = new EnumMap<>(Rarity.class);
        for (FishType type : available) {
            Rarity rarity = type.rarity();
            if (rarity.ordinal() > cap.ordinal() || weights.containsKey(rarity)) {
                continue;
            }
            RarityConfig rc = config.get(rarity);
            double weight = rc.weight() * (1 + rc.levelBonus() * Math.max(0, level - 1));
            if (rarity.atLeast(Rarity.RARE)) {
                weight *= rareMultiplier;
            }
            if (weight > 0) {
                weights.put(rarity, weight);
            }
        }
        return weights;
    }

    public static <T> T pick(Map<T, Double> weights, RandomGenerator random) {
        double total = 0;
        for (double w : weights.values()) {
            total += w;
        }
        if (total <= 0) {
            throw new IllegalArgumentException("nichts zum Auswählen");
        }
        double roll = random.nextDouble() * total;
        T last = null;
        for (Map.Entry<T, Double> entry : weights.entrySet()) {
            last = entry.getKey();
            roll -= entry.getValue();
            if (roll < 0) {
                return last;
            }
        }
        return last; // Rundungsfehler
    }

    public static <T> T pick(List<T> items, ToDoubleFunction<T> weight, RandomGenerator random) {
        double total = 0;
        for (T item : items) {
            total += weight.applyAsDouble(item);
        }
        double roll = random.nextDouble() * total;
        for (T item : items) {
            roll -= weight.applyAsDouble(item);
            if (roll < 0) {
                return item;
            }
        }
        return items.getLast();
    }

    /**
     * Zufällige Größe mit einer Zehntel-Nachkommastelle. Mit skew > 1 landen die meisten Fische
     * im unteren Bereich, richtig große Exemplare sind entsprechend selten.
     */
    public static double size(double min, double max, double skew, RandomGenerator random) {
        double t = Math.pow(random.nextDouble(), skew);
        double size = min + (max - min) * t;
        return Math.round(size * 10) / 10.0;
    }

    public static double contestPoints(double rarityPoints, double relativeSize) {
        return Math.round(rarityPoints * (0.5 + relativeSize) * 10) / 10.0;
    }

    public static double price(double basePrice, double priceFactor, double relativeSize,
                               double sizeFactorMin, double sizeFactorMax) {
        double sizeFactor = sizeFactorMin + (sizeFactorMax - sizeFactorMin) * relativeSize;
        return Math.round(basePrice * priceFactor * sizeFactor * 100) / 100.0;
    }
}
