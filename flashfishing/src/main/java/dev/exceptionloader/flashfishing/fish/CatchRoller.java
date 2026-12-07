package dev.exceptionloader.flashfishing.fish;

import dev.exceptionloader.flashfishing.antifarm.CatchQuality;
import dev.exceptionloader.flashfishing.config.Settings;
import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.enchantments.Enchantment;
import org.bukkit.entity.FishHook;
import org.bukkit.entity.Player;
import org.bukkit.inventory.EquipmentSlot;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.PlayerInventory;
import org.jspecify.annotations.Nullable;

import java.util.List;
import java.util.Map;
import java.util.function.Supplier;
import java.util.random.RandomGenerator;

/**
 * Entscheidet, was am Haken hängt. Schaut sich Biom, Tageszeit, Wetter, Köder und Angel an
 * und überlässt das Würfeln dann {@link CatchTable}.
 */
public final class CatchRoller {

    public sealed interface Outcome permits FishCatch, FindCatch, JunkCatch {
    }

    /** {@code baitSlot} = Hand mit dem Köder, der nach dem Fang verbraucht wird, sonst null */
    public record FishCatch(FishType type, double size, @Nullable EquipmentSlot baitSlot) implements Outcome {
    }

    public record FindCatch(Settings.Find find) implements Outcome {
    }

    public record JunkCatch(Material material) implements Outcome {
    }

    private final Supplier<Settings> settings;
    private final Supplier<FishRegistry> registry;

    public CatchRoller(Supplier<Settings> settings, Supplier<FishRegistry> registry) {
        this.settings = settings;
        this.registry = registry;
    }

    public Outcome roll(Player player, FishHook hook, @Nullable EquipmentSlot rodHand, int level,
                        CatchQuality quality, RandomGenerator random) {
        Settings s = settings.get();
        Settings.CatchSettings catching = s.catching();

        // Farm-Fänge bringen nur Müll. Ein gewöhnlicher Fisch wäre verkaufbar und würde eine Farm doch lohnen.
        if (quality == CatchQuality.POOR) {
            return junk(catching, random);
        }

        // das Biom liegt am Schwimmer; gehört der Block nicht zu unserer Region, nehmen wir den Spieler
        Location where = Bukkit.isOwnedByCurrentRegion(hook.getLocation()) ? hook.getLocation() : player.getLocation();
        List<FishType> available = available(where);

        if (random.nextDouble() < catching.junkChance()) {
            return junk(catching, random);
        }
        if (quality == CatchQuality.FULL && !s.finds().isEmpty() && random.nextDouble() < catching.findChance()) {
            return new FindCatch(CatchTable.pick(s.finds(), Settings.Find::weight, random));
        }

        PlayerInventory inventory = player.getInventory();
        EquipmentSlot rodSlot = rodHand == EquipmentSlot.OFF_HAND ? EquipmentSlot.OFF_HAND : EquipmentSlot.HAND;
        EquipmentSlot baitSlot = rodSlot == EquipmentSlot.HAND ? EquipmentSlot.OFF_HAND : EquipmentSlot.HAND;
        ItemStack rod = inventory.getItem(rodSlot);
        ItemStack baitItem = inventory.getItem(baitSlot);

        Material bait = null;
        double multiplier = 1;
        if (!baitItem.isEmpty() && s.baits().containsKey(baitItem.getType())) {
            bait = baitItem.getType();
            multiplier *= s.baits().get(bait);
        }
        if (rod.getType() == Material.FISHING_ROD) {
            multiplier *= 1 + rod.getEnchantmentLevel(Enchantment.LUCK_OF_THE_SEA) * catching.luckBonusPerLevel();
        }

        Rarity cap = quality == CatchQuality.REDUCED ? Rarity.UNCOMMON : Rarity.LEGENDARY;
        Map<Rarity, Double> weights = CatchTable.weights(s.rarities(), available, level, multiplier, cap);
        if (weights.isEmpty()) {
            return junk(catching, random);
        }

        Rarity rarity = CatchTable.pick(weights, random);
        Material usedBait = bait;
        List<FishType> candidates = available.stream().filter(t -> t.rarity() == rarity).toList();
        FishType type = CatchTable.pick(candidates,
                t -> t.weight() * (usedBait != null && usedBait == t.bait() ? s.favoriteBaitFactor() : 1),
                random);

        double size = CatchTable.size(type.minSize(), type.maxSize(), catching.sizeSkew(), random);

        // Verbraucht wird ein Köder nur, wenn er etwas gebracht hat. Brot als Proviant in der Zweithand
        // soll nicht bei jedem Barsch verschwinden.
        boolean rareInPlay = weights.keySet().stream().anyMatch(r -> r.atLeast(Rarity.RARE));
        boolean baitWorked = bait != null && (bait == type.bait() || (s.baits().get(bait) > 1 && rareInPlay));
        return new FishCatch(type, size, baitWorked ? baitSlot : null);
    }

    /** Alle Fische, die an dieser Stelle gerade beißen können. */
    public List<FishType> available(Location location) {
        World world = location.getWorld();
        String biome = location.getBlock().getBiome().getKey().asString();
        long time = world.getTime();
        boolean night = time >= 13000 && time < 23000;
        boolean raining = world.hasStorm();
        boolean thundering = world.isThundering();

        return registry.get().all().stream()
                .filter(type -> type.conditions().matches(biome, night, raining, thundering))
                .toList();
    }

    private static JunkCatch junk(Settings.CatchSettings catching, RandomGenerator random) {
        List<Material> junk = catching.junk();
        return new JunkCatch(junk.get(random.nextInt(junk.size())));
    }
}
