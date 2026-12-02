package dev.exceptionloader.flashfishing.menu;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;

class IconsTest {

    @Test
    void centersRows() {
        assertArrayEquals(new int[]{4}, Icons.centered(1));
        assertArrayEquals(new int[]{3, 5}, Icons.centered(2));
        assertArrayEquals(new int[]{1, 3, 5, 7}, Icons.centered(4));
        assertArrayEquals(new int[]{0, 2, 4, 6, 8}, Icons.centered(5));
        assertArrayEquals(new int[]{1, 2, 3, 4, 5, 6, 7}, Icons.centered(7));
        assertArrayEquals(new int[]{0, 1, 2, 3, 4, 5, 6, 7, 8}, Icons.centered(9));
        assertArrayEquals(new int[0], Icons.centered(0));
    }
}
