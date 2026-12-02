package dev.exceptionloader.flashfishing.fish;

import net.kyori.adventure.text.format.TextColor;

public record RarityConfig(
        TextColor color,
        double weight,
        int xp,
        double price,
        double contestPoints,
        double levelBonus
) {
}
