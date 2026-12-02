package dev.exceptionloader.flashfishing.fish;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class FishItemsTest {

    @Test
    void wrapsNotesForLore() {
        List<String> lines = FishItems.wrap("Wer das findet: Der Wels im Sumpf hat meine Angel. Ich will sie zurück.", 34);
        assertTrue(lines.size() > 1);
        lines.forEach(line -> assertTrue(line.length() <= 34, line));
        assertEquals("Wer das findet: Der Wels im Sumpf hat meine Angel. Ich will sie zurück.", String.join(" ", lines));
    }
}
