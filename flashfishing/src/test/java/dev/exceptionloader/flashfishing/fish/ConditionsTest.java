package dev.exceptionloader.flashfishing.fish;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ConditionsTest {

    @Test
    void globMatchesLikeExpected() {
        assertTrue(Conditions.glob("*ocean", "deep_cold_ocean"));
        assertTrue(Conditions.glob("*ocean", "ocean"));
        assertTrue(Conditions.glob("deep_*ocean", "deep_ocean"));
        assertTrue(Conditions.glob("deep_*ocean", "deep_lukewarm_ocean"));
        assertTrue(Conditions.glob("*river*", "frozen_river"));
        assertTrue(Conditions.glob("swamp", "swamp"));

        assertFalse(Conditions.glob("deep_*ocean", "cold_ocean"));
        assertFalse(Conditions.glob("swamp", "mangrove_swamp"));
        assertFalse(Conditions.glob("*ocean", "ocean_monument"));
    }

    @Test
    void biomeKeysWithNamespace() {
        Conditions river = new Conditions(List.of("*river*"), Conditions.Time.ANY, Conditions.Weather.ANY);
        assertTrue(river.matchesBiome("minecraft:river"));
        assertFalse(river.matchesBiome("minecraft:plains"));

        Conditions custom = new Conditions(List.of("terralith:*"), Conditions.Time.ANY, Conditions.Weather.ANY);
        assertTrue(custom.matchesBiome("terralith:moonlight_valley"));
        assertFalse(custom.matchesBiome("minecraft:river"));
    }

    @Test
    void timeAndWeather() {
        Conditions nightRain = new Conditions(List.of(), Conditions.Time.NIGHT, Conditions.Weather.RAIN);
        assertTrue(nightRain.matches("minecraft:ocean", true, true, false));
        assertTrue(nightRain.matches("minecraft:ocean", true, true, true));
        assertFalse(nightRain.matches("minecraft:ocean", false, true, false));
        assertFalse(nightRain.matches("minecraft:ocean", true, false, false));

        Conditions thunder = new Conditions(List.of(), Conditions.Time.ANY, Conditions.Weather.THUNDER);
        assertFalse(thunder.matches("minecraft:ocean", false, true, false));
        assertTrue(thunder.matches("minecraft:ocean", false, true, true));

        Conditions clear = new Conditions(List.of(), Conditions.Time.DAY, Conditions.Weather.CLEAR);
        assertTrue(clear.matches("minecraft:ocean", false, false, false));
        assertFalse(clear.matches("minecraft:ocean", false, true, false));
    }
}
