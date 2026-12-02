package dev.exceptionloader.flashfishing.fish;

import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.SplittableRandom;

import static dev.exceptionloader.flashfishing.fish.TestFish.fish;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class CatchTableTest {

    private final List<FishType> allRarities = List.of(
            fish("a", Rarity.COMMON, 10, 20),
            fish("b", Rarity.UNCOMMON, 10, 20),
            fish("c", Rarity.RARE, 10, 20),
            fish("d", Rarity.EPIC, 10, 20),
            fish("e", Rarity.LEGENDARY, 10, 20));

    @Test
    void rarityWithoutAvailableFishIsLeftOut() {
        List<FishType> noLegendary = allRarities.subList(0, 4);
        Map<Rarity, Double> weights = CatchTable.weights(TestFish.rarities(), noLegendary, 1, 1, Rarity.LEGENDARY);
        assertFalse(weights.containsKey(Rarity.LEGENDARY));
        assertEquals(4, weights.size());
    }

    @Test
    void capLimitsRarity() {
        Map<Rarity, Double> weights = CatchTable.weights(TestFish.rarities(), allRarities, 50, 2, Rarity.UNCOMMON);
        assertEquals(List.of(Rarity.COMMON, Rarity.UNCOMMON), List.copyOf(weights.keySet()));
    }

    @Test
    void levelAndBaitOnlyBoostRareAndAbove() {
        Map<Rarity, Double> base = CatchTable.weights(TestFish.rarities(), allRarities, 1, 1, Rarity.LEGENDARY);
        Map<Rarity, Double> boosted = CatchTable.weights(TestFish.rarities(), allRarities, 11, 1.5, Rarity.LEGENDARY);

        assertEquals(base.get(Rarity.COMMON), boosted.get(Rarity.COMMON));
        // Level 11: +10 * 1 % beim Ungewöhnlichen, aber kein Köderbonus
        assertEquals(250 * 1.1, boosted.get(Rarity.UNCOMMON), 1e-9);
        // Level 11 mit Köder: 7 * (1 + 10 * 0.025) * 1.5
        assertEquals(7 * 1.25 * 1.5, boosted.get(Rarity.LEGENDARY), 1e-9);
    }

    @Test
    void legendaryStaysRareEvenAtMaxLevel() {
        Map<Rarity, Double> weights = CatchTable.weights(TestFish.rarities(), allRarities, 50, 1, Rarity.LEGENDARY);
        double total = weights.values().stream().mapToDouble(Double::doubleValue).sum();
        double legendary = weights.get(Rarity.LEGENDARY) / total;
        assertTrue(legendary < 0.02, "legendär bei Level 50: " + legendary);
    }

    @Test
    void pickRoughlyFollowsWeights() {
        Map<String, Double> weights = new LinkedHashMap<>();
        weights.put("oft", 90.0);
        weights.put("selten", 10.0);
        SplittableRandom random = new SplittableRandom(42);

        int rare = 0;
        for (int i = 0; i < 100_000; i++) {
            if (CatchTable.pick(weights, random).equals("selten")) {
                rare++;
            }
        }
        assertEquals(0.10, rare / 100_000.0, 0.01);
    }

    @Test
    void sizeStaysInRangeAndBigOnesAreRare() {
        SplittableRandom random = new SplittableRandom(7);
        int big = 0;
        for (int i = 0; i < 50_000; i++) {
            double size = CatchTable.size(50, 130, 1.7, random);
            assertTrue(size >= 50 && size <= 130, "Größe außerhalb: " + size);
            assertEquals(size, Math.round(size * 10) / 10.0, 1e-9);
            if (size >= 122) {
                big++;
            }
        }
        // die obersten 10 % der Spanne: bei skew 1.7 gut 6 % aller Fänge
        double share = big / 50_000.0;
        assertTrue(share > 0.04 && share < 0.08, "Anteil großer Fische: " + share);
    }

    @Test
    void priceDependsOnSize() {
        assertEquals(18.0, CatchTable.price(30, 1, 0, 0.6, 1.6), 1e-9);
        assertEquals(48.0, CatchTable.price(30, 1, 1, 0.6, 1.6), 1e-9);
        assertEquals(39.6, CatchTable.price(30, 1.2, 0.5, 0.6, 1.6), 1e-9);
    }

    @Test
    void contestPoints() {
        assertEquals(0.5, CatchTable.contestPoints(1, 0), 1e-9);
        assertEquals(105.0, CatchTable.contestPoints(70, 1), 1e-9);
    }

    @Test
    void relativeSize() {
        FishType pike = fish("hecht", Rarity.RARE, 50, 130);
        assertEquals(0, pike.relativeSize(50), 1e-9);
        assertEquals(0.5, pike.relativeSize(90), 1e-9);
        assertEquals(1, pike.relativeSize(500), 1e-9);
        assertTrue(pike.fits(130));
        assertFalse(pike.fits(130.1));
    }

    @Test
    void emptyWeightsWhenNothingBites() {
        assertTrue(CatchTable.weights(TestFish.rarities(), List.of(), 1, 1, Rarity.LEGENDARY).isEmpty());
    }
}
