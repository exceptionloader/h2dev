package dev.exceptionloader.flashfishing.listener;

import dev.exceptionloader.flashfishing.FlashFishing;
import dev.exceptionloader.flashfishing.angler.AnglerProfile;
import dev.exceptionloader.flashfishing.angler.Leveling;
import dev.exceptionloader.flashfishing.angler.ServerRecords;
import dev.exceptionloader.flashfishing.antifarm.AntiFarm;
import dev.exceptionloader.flashfishing.antifarm.CatchQuality;
import dev.exceptionloader.flashfishing.config.Lang;
import dev.exceptionloader.flashfishing.config.Messages;
import dev.exceptionloader.flashfishing.config.Settings;
import dev.exceptionloader.flashfishing.fish.CatchRoller;
import dev.exceptionloader.flashfishing.fish.FishData;
import dev.exceptionloader.flashfishing.fish.FishType;
import dev.exceptionloader.flashfishing.fish.Rarity;
import dev.exceptionloader.flashfishing.fish.RarityConfig;
import dev.exceptionloader.flashfishing.storage.AnglerStore;
import dev.exceptionloader.flashfishing.util.Formats;
import net.kyori.adventure.key.Key;
import net.kyori.adventure.sound.Sound;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.minimessage.tag.resolver.Placeholder;
import net.kyori.adventure.text.minimessage.tag.resolver.TagResolver;
import org.bukkit.entity.Item;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerFishEvent;
import org.bukkit.inventory.ItemStack;

import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;

public final class FishingListener implements Listener {

    private static final Sound RARE_CATCH = Sound.sound(Key.key("entity.experience_orb.pickup"), Sound.Source.PLAYER, 0.8f, 0.7f);
    private static final Sound LEGENDARY_CATCH = Sound.sound(Key.key("ui.toast.challenge_complete"), Sound.Source.PLAYER, 0.7f, 1.2f);
    private static final Sound LEVEL_UP = Sound.sound(Key.key("entity.player.levelup"), Sound.Source.PLAYER, 0.8f, 1.0f);

    private final FlashFishing plugin;

    public FishingListener(FlashFishing plugin) {
        this.plugin = plugin;
    }

    @EventHandler(priority = EventPriority.HIGH, ignoreCancelled = true)
    public void onFish(PlayerFishEvent event) {
        Player player = event.getPlayer();
        if (plugin.settings().disabledWorlds().contains(player.getWorld().getName().toLowerCase(Locale.ROOT))) {
            return;
        }
        switch (event.getState()) {
            case FISHING -> plugin.antiFarm().onCast(player, event.getHook(), System.currentTimeMillis());
            case CAUGHT_FISH -> {
                if (event.getCaught() instanceof Item caught) {
                    onCatch(event, player, caught);
                }
            }
            default -> {
            }
        }
    }

    private void onCatch(PlayerFishEvent event, Player player, Item caught) {
        AnglerProfile profile = plugin.profiles().get(player.getUniqueId());
        if (profile == null) {
            // sollte praktisch nie passieren, Profile werden schon beim Login geladen
            event.setCancelled(true);
            plugin.messages().send(player, "catch.not-loaded");
            plugin.profiles().load(player.getUniqueId(), player.getName());
            return;
        }

        Settings settings = plugin.settings();
        long now = System.currentTimeMillis();
        if (!settings.catching().vanillaExp()) {
            event.setExpToDrop(0);
        }

        AntiFarm.Verdict verdict = plugin.antiFarm().check(player, event.getHook(), now);
        plugin.antiFarm().warn(player, verdict.reason(), plugin.messages());
        if (verdict.quality() == CatchQuality.POOR) {
            // auch keine Vanilla-Erfahrung, sonst wäre eine Farm immer noch gut für Mending
            event.setExpToDrop(0);
        }

        int level = settings.leveling().level(profile.xp());
        CatchRoller.Outcome outcome = plugin.roller().roll(player, event.getHook(), event.getHand(), level,
                verdict.quality(), ThreadLocalRandom.current());

        switch (outcome) {
            case CatchRoller.FishCatch fish -> handleFish(player, profile, caught, fish, verdict.quality(), now);
            case CatchRoller.FindCatch find -> handleFind(player, profile, caught, find);
            case CatchRoller.JunkCatch junk -> {
                caught.setItemStack(ItemStack.of(junk.material()));
                plugin.messages().actionBar(player, "catch.junk");
            }
        }
    }

    private void handleFish(Player player, AnglerProfile profile, Item caught, CatchRoller.FishCatch fish,
                            CatchQuality quality, long now) {
        Settings settings = plugin.settings();
        Messages messages = plugin.messages();
        Leveling leveling = settings.leveling();
        FishType type = fish.type();
        double size = fish.size();
        Lang lang = messages.lang(player);

        FishData data = new FishData(UUID.randomUUID(), type.id(), size, player.getUniqueId(), player.getName(), now);
        caught.setItemStack(plugin.items().create(type, data, lang));
        caught.setOwner(player.getUniqueId());

        if (fish.baitSlot() != null) {
            ItemStack bait = player.getInventory().getItem(fish.baitSlot());
            bait.subtract();
            player.getInventory().setItem(fish.baitSlot(), bait);
        }

        RarityConfig rarity = settings.rarity(type.rarity());
        double relative = type.relativeSize(size);
        long xp = switch (quality) {
            case FULL -> leveling.xpFor(rarity.xp(), relative);
            case REDUCED -> leveling.xpFor(rarity.xp(), relative) / 2;
            case POOR -> 0;
        };

        AnglerProfile.CatchUpdate update = profile.addCatch(type.id(), size, xp, now, leveling);
        plugin.anglers().saveCatch(
                new AnglerStore.CatchRecord(data.catchId(), player.getUniqueId(), type.id(), size, now),
                update.snapshot(), update.entry());

        TagResolver fishTags = TagResolver.resolver(
                Placeholder.component("fish", plugin.items().name(type, lang)),
                Placeholder.unparsed("article", type.text(lang).article()),
                Placeholder.unparsed("size", Formats.decimal(size, lang)));
        player.sendMessage(messages.get(lang, "catch.fish", fishTags));

        if (update.newSpecies()) {
            player.sendMessage(messages.get(lang, "catch.new-species", fishTags));
        } else if (update.personalRecord()) {
            player.sendMessage(messages.get(lang, "catch.personal-record", fishTags,
                    Placeholder.unparsed("old", Formats.decimal(update.previousBest(), lang))));
        }

        if (xp > 0) {
            showXp(player, lang, xp, update.snapshot().xp());
        }
        if (update.levelUp()) {
            player.sendMessage(messages.get(lang, "catch.level-up",
                    Placeholder.unparsed("level", String.valueOf(update.newLevel()))));
            player.playSound(LEVEL_UP);
        } else if (type.rarity() == Rarity.LEGENDARY) {
            player.playSound(LEGENDARY_CATCH);
        } else if (type.rarity().atLeast(Rarity.RARE)) {
            player.playSound(RARE_CATCH);
        }

        if (player.getInventory().firstEmpty() == -1) {
            player.sendMessage(messages.get(lang, "catch.inventory-full"));
        }

        // Farm-Fänge zählen weder im Wettbewerb noch für Rekorde
        if (quality == CatchQuality.POOR) {
            return;
        }
        plugin.contests().onCatch(player, type, size, now);

        Settings.CatchSettings catching = settings.catching();
        ServerRecords.Result record = plugin.records().offer(type.id(), size, player.getUniqueId(), player.getName());
        if (record.beaten() && type.rarity().atLeast(catching.announceRecordsFrom())) {
            messages.broadcast("catch.server-record", l -> catchTags(player, type, size, l));
        } else if (type.rarity().atLeast(catching.announceFrom())) {
            messages.broadcast("catch.broadcast", l -> catchTags(player, type, size, l));
        }
    }

    private void handleFind(Player player, AnglerProfile profile, Item caught, CatchRoller.FindCatch find) {
        Messages messages = plugin.messages();
        Lang lang = messages.lang(player);

        ItemStack item = find.find().note()
                ? plugin.items().messageBottle(find.find(), lang, ThreadLocalRandom.current())
                : ItemStack.of(find.find().material());
        caught.setItemStack(item);
        caught.setOwner(player.getUniqueId());

        // ein Fund gibt so viel XP wie ein seltener Fisch
        Settings settings = plugin.settings();
        long xp = settings.rarity(Rarity.RARE).xp();
        int oldLevel = profile.addXp(xp, settings.leveling());
        AnglerProfile.Snapshot snapshot = profile.snapshot();
        plugin.anglers().saveProfile(snapshot);

        player.sendMessage(messages.get(lang, "catch.find", Placeholder.component("item", item.effectiveName())));
        player.playSound(RARE_CATCH);
        showXp(player, lang, xp, snapshot.xp());

        int newLevel = settings.leveling().level(snapshot.xp());
        if (newLevel > oldLevel) {
            player.sendMessage(messages.get(lang, "catch.level-up", Placeholder.unparsed("level", String.valueOf(newLevel))));
            player.playSound(LEVEL_UP);
        }
        if (player.getInventory().firstEmpty() == -1) {
            player.sendMessage(messages.get(lang, "catch.inventory-full"));
        }
    }

    private void showXp(Player player, Lang lang, long gained, long totalXp) {
        Leveling.Progress progress = plugin.settings().leveling().progress(totalXp);
        Messages messages = plugin.messages();
        Component bar = progress.maxed()
                ? messages.get(lang, "catch.xp-max", Placeholder.unparsed("xp", String.valueOf(gained)))
                : messages.get(lang, "catch.xp",
                        Placeholder.unparsed("xp", String.valueOf(gained)),
                        Placeholder.unparsed("current", Formats.whole(progress.xpInLevel(), lang)),
                        Placeholder.unparsed("needed", Formats.whole(progress.xpNeeded(), lang)));
        player.sendActionBar(bar);
    }

    private TagResolver catchTags(Player player, FishType type, double size, Lang lang) {
        return TagResolver.resolver(
                Placeholder.unparsed("player", player.getName()),
                Placeholder.component("fish", plugin.items().name(type, lang)),
                Placeholder.unparsed("article", type.text(lang).article()),
                Placeholder.unparsed("size", Formats.decimal(size, lang)));
    }
}
