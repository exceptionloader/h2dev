package dev.exceptionloader.flashfishing.menu;

import dev.exceptionloader.flashfishing.FlashFishing;
import dev.exceptionloader.flashfishing.Perms;
import dev.exceptionloader.flashfishing.angler.AnglerProfile;
import dev.exceptionloader.flashfishing.angler.BookEntry;
import dev.exceptionloader.flashfishing.angler.Leveling;
import dev.exceptionloader.flashfishing.config.Lang;
import dev.exceptionloader.flashfishing.config.Messages;
import dev.exceptionloader.flashfishing.config.Settings;
import dev.exceptionloader.flashfishing.contest.Contest;
import dev.exceptionloader.flashfishing.fish.FishRegistry;
import dev.exceptionloader.flashfishing.fish.FishType;
import dev.exceptionloader.flashfishing.fish.Rarity;
import dev.exceptionloader.flashfishing.fish.RarityConfig;
import dev.exceptionloader.flashfishing.storage.AnglerStore;
import dev.exceptionloader.flashfishing.util.Formats;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.minimessage.tag.resolver.Placeholder;
import net.kyori.adventure.text.minimessage.tag.resolver.TagResolver;
import org.bukkit.Material;
import org.bukkit.entity.Player;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.meta.SkullMeta;

import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Das Fischbuch: eine Reihe pro Seltenheit, unten Level, Verkaufen und Wettbewerb.
 */
public final class FishBookMenu extends Menu {

    private static final int PROFILE_SLOT = 47;
    private static final int SELL_SLOT = 49;
    private static final int CONTEST_SLOT = 51;

    private final FlashFishing ff;
    private final AnglerProfile profile;
    private final Lang lang;

    public FishBookMenu(FlashFishing plugin, Player viewer, AnglerProfile profile) {
        super(plugin, viewer, 6, title(plugin, viewer, profile));
        this.ff = plugin;
        this.profile = profile;
        this.lang = plugin.messages().lang(viewer);
        build();
    }

    private static Component title(FlashFishing plugin, Player viewer, AnglerProfile profile) {
        Messages messages = plugin.messages();
        return messages.get(messages.lang(viewer), "book.title",
                Placeholder.unparsed("caught", String.valueOf(caughtSpecies(plugin.fish(), profile))),
                Placeholder.unparsed("total", String.valueOf(plugin.fish().size())));
    }

    // Einträge zu Fischen, die inzwischen aus der fish.yml geflogen sind, zählen nicht mit
    private static int caughtSpecies(FishRegistry registry, AnglerProfile profile) {
        int count = 0;
        for (String id : profile.book().keySet()) {
            if (registry.get(id) != null) {
                count++;
            }
        }
        return count;
    }

    private void build() {
        Map<String, BookEntry> book = profile.book();
        for (Rarity rarity : Rarity.values()) {
            List<FishType> fish = ff.fish().of(rarity);
            int[] columns = Icons.centered(fish.size());
            for (int i = 0; i < columns.length; i++) {
                FishType type = fish.get(i);
                BookEntry entry = book.get(type.id());
                set(rarity.ordinal() * 9 + columns[i], entry == null ? unknownIcon(type) : fishIcon(type, entry));
            }
        }

        set(PROFILE_SLOT, profileIcon());
        set(SELL_SLOT, Icons.icon(Material.EMERALD,
                ff.messages().get(lang, "book.sell-name"),
                ff.messages().lore(lang, "book.sell-lore")), event -> {
            if (!viewer.hasPermission(Perms.SELL)) {
                ff.messages().send(viewer, "general.no-permission");
                return;
            }
            later(() -> new SellMenu(ff, viewer).open());
        });
        set(CONTEST_SLOT, contestIcon(), event -> later(() -> {
            viewer.closeInventory();
            ff.contests().sendStatus(viewer);
        }));
    }

    private ItemStack fishIcon(FishType type, BookEntry entry) {
        Messages messages = ff.messages();
        FishType.Texts text = type.text(lang);

        List<Component> lore = new ArrayList<>(messages.lore(lang, "book.caught-lore",
                Placeholder.component("rarity", ff.items().rarityName(type.rarity(), lang)),
                Placeholder.unparsed("amount", Formats.whole(entry.amount(), lang)),
                Placeholder.unparsed("best", Formats.decimal(entry.bestSize(), lang)),
                Placeholder.unparsed("min", Formats.decimal(type.minSize(), lang)),
                Placeholder.unparsed("max", Formats.decimal(type.maxSize(), lang))));

        AnglerStore.RecordHolder record = ff.records().get(type.id());
        if (record != null) {
            lore.add(Messages.item(messages.get(lang, "book.record-lore",
                    Placeholder.unparsed("size", Formats.decimal(record.size(), lang)),
                    Placeholder.unparsed("player", record.name()))));
        }

        lore.add(Component.empty());
        if (!text.hint().isEmpty()) {
            lore.add(Messages.item(messages.get(lang, "book.hint-lore", Placeholder.unparsed("hint", text.hint()))));
        }
        if (type.bait() != null) {
            lore.add(Messages.item(messages.get(lang, "book.bait-lore",
                    Placeholder.component("bait", Component.translatable(type.bait().translationKey())))));
        }
        if (!text.lore().isEmpty()) {
            lore.add(Component.empty());
            lore.add(Messages.item(messages.get(lang, "book.flavor-lore", Placeholder.unparsed("flavor", text.lore()))));
        }

        ItemStack icon = Icons.icon(type.material(), ff.items().name(type, lang), lore);
        if (type.model() != null) {
            icon.editMeta(meta -> meta.setItemModel(type.model()));
        }
        return icon;
    }

    // Unbekannte Fische verraten nur Seltenheit und wo man suchen muss, nicht wie sie heißen
    private ItemStack unknownIcon(FishType type) {
        Messages messages = ff.messages();
        List<Component> lore = new ArrayList<>(messages.lore(lang, "book.unknown-lore",
                Placeholder.component("rarity", ff.items().rarityName(type.rarity(), lang))));
        String hint = type.text(lang).hint();
        if (!hint.isEmpty()) {
            lore.add(Component.empty());
            lore.add(Messages.item(messages.get(lang, "book.hint-lore", Placeholder.unparsed("hint", hint))));
        }
        return Icons.icon(Material.GRAY_DYE, messages.get(lang, "book.unknown-name"), lore);
    }

    private ItemStack profileIcon() {
        Messages messages = ff.messages();
        Settings settings = ff.settings();
        Leveling.Progress progress = settings.leveling().progress(profile.xp());

        // wie viel öfter "selten oder besser" beißt als auf Level 1, wenn gerade alle Seltenheiten verfügbar sind
        double base = rareShare(settings, 1);
        double bonus = base > 0 ? (rareShare(settings, progress.level()) / base - 1) * 100 : 0;
        TagResolver tags = TagResolver.resolver(
                Placeholder.unparsed("level", String.valueOf(progress.level())),
                Placeholder.unparsed("xp", Formats.whole(progress.xpInLevel(), lang)),
                Placeholder.unparsed("needed", Formats.whole(progress.xpNeeded(), lang)),
                Placeholder.parsed("bar", Formats.progressBar(
                        progress.xpNeeded() == 0 ? 1 : (double) progress.xpInLevel() / progress.xpNeeded(), 30)),
                Placeholder.unparsed("catches", Formats.whole(profile.catches(), lang)),
                Placeholder.unparsed("caught", String.valueOf(caughtSpecies(ff.fish(), profile))),
                Placeholder.unparsed("total", String.valueOf(ff.fish().size())),
                Placeholder.unparsed("bonus", String.valueOf(Math.round(bonus))));

        ItemStack head = Icons.icon(Material.PLAYER_HEAD,
                messages.get(lang, "book.profile-name", tags),
                messages.lore(lang, progress.maxed() ? "book.profile-lore-max" : "book.profile-lore", tags));
        head.editMeta(SkullMeta.class, meta -> meta.setOwningPlayer(viewer));
        return head;
    }

    private static double rareShare(Settings settings, int level) {
        double rare = 0;
        double total = 0;
        for (Rarity rarity : Rarity.values()) {
            RarityConfig config = settings.rarity(rarity);
            double weight = config.weight() * (1 + config.levelBonus() * (level - 1));
            total += weight;
            if (rarity.atLeast(Rarity.RARE)) {
                rare += weight;
            }
        }
        return total <= 0 ? 0 : rare / total;
    }

    private ItemStack contestIcon() {
        Messages messages = ff.messages();
        Contest running = ff.contests().current();
        List<Component> lore;

        if (running != null) {
            int place = ff.contests().placeOf(running, viewer.getUniqueId());
            lore = messages.lore(lang, "book.contest-running-lore",
                    Placeholder.unparsed("time", Formats.duration(running.endsAt() - System.currentTimeMillis())),
                    Placeholder.unparsed("place", place > 0 ? String.valueOf(place) : "-"));
        } else {
            Optional<ZonedDateTime> next = ff.contests().next();
            if (next.isPresent()) {
                DateTimeFormatter format = DateTimeFormatter.ofPattern(messages.raw(lang, "contest.date-format"), lang.locale());
                lore = messages.lore(lang, "book.contest-next-lore", Placeholder.unparsed("date", format.format(next.get())));
            } else {
                lore = messages.lore(lang, "book.contest-none-lore");
            }
        }
        return Icons.icon(Material.CLOCK, messages.get(lang, "book.contest-name"), lore);
    }
}
