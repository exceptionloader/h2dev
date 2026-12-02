package dev.exceptionloader.flashfishing.fish;

import java.util.UUID;

/** Was in einem Fisch-Item steckt. */
public record FishData(UUID catchId, String fishId, double size, UUID anglerId, String anglerName, long caughtAt) {
}
