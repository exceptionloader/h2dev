package dev.exceptionloader.flashfishing.angler;

/** Ein Eintrag im Fischbuch: wie oft gefangen, größter Fang, wann zum ersten Mal. */
public record BookEntry(String fishId, int amount, double bestSize, long firstCaught) {
}
