package dev.exceptionloader.flashfishing.antifarm;

import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.block.Block;
import org.bukkit.block.BlockFace;
import org.bukkit.block.data.Levelled;
import org.bukkit.block.data.Waterlogged;
import org.bukkit.entity.FishHook;

import java.util.Set;

/**
 * Gleiche Regel wie Vanilla (5x5 Wasser, zwei Lagen tief, darüber zwei Lagen Luft), aber an der
 * Wasseroberfläche gemessen. Paper prüft an der aktuellen Position des Schwimmers, und der wird beim
 * Biss ein Stück runtergezogen. In einem flachen Teich kam dann ab und zu "zu klein" raus.
 */
final class OpenWater {

    // Blöcke, die immer voll Wasser stehen und keine Kollision haben
    private static final Set<Material> WATER_PLANTS = Set.of(
            Material.SEAGRASS, Material.TALL_SEAGRASS, Material.KELP, Material.KELP_PLANT, Material.BUBBLE_COLUMN);

    private OpenWater() {
    }

    static boolean check(FishHook hook) {
        Location location = hook.getLocation();
        if (!Bukkit.isOwnedByCurrentRegion(location, 1)) {
            return hook.isInOpenWater();
        }
        Block surface = location.getBlock();
        if (!isWater(surface) && isWater(surface.getRelative(BlockFace.DOWN))) {
            surface = surface.getRelative(BlockFace.DOWN);
        }
        for (int i = 0; i < 2 && isWater(surface.getRelative(BlockFace.UP)); i++) {
            surface = surface.getRelative(BlockFace.UP);
        }

        for (int dx = -2; dx <= 2; dx++) {
            for (int dz = -2; dz <= 2; dz++) {
                if (!isWater(surface.getRelative(dx, -1, dz)) || !isWater(surface.getRelative(dx, 0, dz))
                        || !isFree(surface.getRelative(dx, 1, dz)) || !isFree(surface.getRelative(dx, 2, dz))) {
                    return false;
                }
            }
        }
        return true;
    }

    private static boolean isWater(Block block) {
        Material type = block.getType();
        if (type == Material.WATER) {
            return block.getBlockData() instanceof Levelled levelled && levelled.getLevel() == 0;
        }
        // wie Vanilla: geflutete Blöcke ohne Kollision (Korallen, Korallenfächer, ...) zählen als Wasser
        if (block.getBlockData() instanceof Waterlogged waterlogged && waterlogged.isWaterlogged()) {
            return block.isPassable();
        }
        return WATER_PLANTS.contains(type);
    }

    private static boolean isFree(Block block) {
        return block.getType().isAir() || block.getType() == Material.LILY_PAD;
    }
}
