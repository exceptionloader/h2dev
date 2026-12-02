package dev.exceptionloader.flashfishing.fish;

import dev.exceptionloader.flashfishing.config.Lang;
import dev.exceptionloader.flashfishing.config.Messages;
import dev.exceptionloader.flashfishing.config.Settings;
import dev.exceptionloader.flashfishing.util.Formats;
import io.papermc.paper.persistence.PersistentDataContainerView;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.format.TextDecoration;
import net.kyori.adventure.text.minimessage.tag.resolver.Placeholder;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.NamespacedKey;
import org.bukkit.inventory.ItemStack;
import org.bukkit.persistence.PersistentDataContainer;
import org.bukkit.persistence.PersistentDataType;
import org.bukkit.plugin.Plugin;
import org.jspecify.annotations.Nullable;

import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Supplier;
import java.util.random.RandomGenerator;

/**
 * Baut die Fisch-Items und liest sie wieder aus. Jeder Fisch bekommt eine eigene ID,
 * über die beim Verkauf geprüft wird, ob er schon mal verkauft wurde.
 */
public final class FishItems {

    private final NamespacedKey fishKey;
    private final NamespacedKey sizeKey;
    private final NamespacedKey catchKey;
    private final NamespacedKey anglerKey;
    private final NamespacedKey anglerNameKey;
    private final NamespacedKey caughtKey;

    private final Supplier<Settings> settings;
    private final Supplier<Messages> messages;

    public FishItems(Plugin plugin, Supplier<Settings> settings, Supplier<Messages> messages) {
        this.fishKey = new NamespacedKey(plugin, "fish");
        this.sizeKey = new NamespacedKey(plugin, "size");
        this.catchKey = new NamespacedKey(plugin, "catch");
        this.anglerKey = new NamespacedKey(plugin, "angler");
        this.anglerNameKey = new NamespacedKey(plugin, "angler_name");
        this.caughtKey = new NamespacedKey(plugin, "caught_at");
        this.settings = settings;
        this.messages = messages;
    }

    public Component name(FishType type, Lang lang) {
        return Component.text(type.text(lang).name(), settings.get().rarity(type.rarity()).color(), TextDecoration.BOLD);
    }

    public Component rarityName(Rarity rarity, Lang lang) {
        return Component.text(messages.get().raw(lang, "rarity." + rarity.key()), settings.get().rarity(rarity).color());
    }

    public ItemStack create(FishType type, FishData data, Lang lang) {
        Messages msg = messages.get();
        DateTimeFormatter dateFormat = DateTimeFormatter.ofPattern(msg.raw(lang, "fish-item.date-format"), lang.locale());
        String date = dateFormat.format(Instant.ofEpochMilli(data.caughtAt()).atZone(settings.get().contest().schedule().zone()));

        List<Component> lore = msg.lore(lang, "fish-item.lore",
                Placeholder.component("rarity", rarityName(type.rarity(), lang)),
                Placeholder.unparsed("size", Formats.decimal(data.size(), lang)),
                Placeholder.unparsed("angler", data.anglerName()),
                Placeholder.unparsed("date", date),
                Placeholder.unparsed("flavor", type.text(lang).lore()));

        ItemStack item = ItemStack.of(type.material());
        item.editMeta(meta -> {
            meta.customName(Messages.item(name(type, lang)));
            meta.lore(trimTrailingEmpty(lore));
            if (type.model() != null) {
                meta.setItemModel(type.model());
            }
            if (type.rarity() == Rarity.LEGENDARY) {
                meta.setEnchantmentGlintOverride(true);
            }
            PersistentDataContainer pdc = meta.getPersistentDataContainer();
            pdc.set(fishKey, PersistentDataType.STRING, type.id());
            pdc.set(sizeKey, PersistentDataType.DOUBLE, data.size());
            pdc.set(catchKey, PersistentDataType.STRING, data.catchId().toString());
            pdc.set(anglerKey, PersistentDataType.STRING, data.anglerId().toString());
            pdc.set(anglerNameKey, PersistentDataType.STRING, data.anglerName());
            pdc.set(caughtKey, PersistentDataType.LONG, data.caughtAt());
        });
        return item;
    }

    public Optional<FishData> read(@Nullable ItemStack item) {
        if (item == null || item.isEmpty()) {
            return Optional.empty();
        }
        PersistentDataContainerView pdc = item.getPersistentDataContainer();
        String fishId = pdc.get(fishKey, PersistentDataType.STRING);
        Double size = pdc.get(sizeKey, PersistentDataType.DOUBLE);
        String catchId = pdc.get(catchKey, PersistentDataType.STRING);
        if (fishId == null || size == null || catchId == null) {
            return Optional.empty();
        }
        try {
            String angler = pdc.get(anglerKey, PersistentDataType.STRING);
            return Optional.of(new FishData(
                    UUID.fromString(catchId),
                    fishId,
                    size,
                    angler != null ? UUID.fromString(angler) : new UUID(0, 0),
                    pdc.getOrDefault(anglerNameKey, PersistentDataType.STRING, "?"),
                    pdc.getOrDefault(caughtKey, PersistentDataType.LONG, 0L)));
        } catch (IllegalArgumentException e) {
            return Optional.empty();
        }
    }

    public boolean isFish(@Nullable ItemStack item, UUID catchId) {
        return read(item).map(data -> data.catchId().equals(catchId)).orElse(false);
    }

    /**
     * Kopie fürs Menü, ohne unsere Daten. Selbst wenn so ein Item irgendwie aus dem Menü
     * herauskommt, lässt es sich nicht verkaufen.
     */
    public ItemStack displayCopy(ItemStack item) {
        ItemStack copy = item.clone();
        copy.editPersistentDataContainer(pdc -> {
            pdc.remove(fishKey);
            pdc.remove(sizeKey);
            pdc.remove(catchKey);
            pdc.remove(anglerKey);
            pdc.remove(anglerNameKey);
            pdc.remove(caughtKey);
        });
        return copy;
    }

    public ItemStack messageBottle(Settings.Find find, Lang lang, RandomGenerator random) {
        Messages msg = messages.get();
        List<String> notes = msg.rawList(lang, "find.message-bottle.notes");
        String note = notes.get(random.nextInt(notes.size()));

        List<Component> lore = new ArrayList<>();
        for (String line : wrap(note, 34)) {
            lore.add(Component.text(line, NamedTextColor.GRAY, TextDecoration.ITALIC));
        }

        ItemStack item = ItemStack.of(find.material());
        item.editMeta(meta -> {
            meta.customName(Messages.item(msg.get(lang, "find.message-bottle.name")));
            meta.lore(lore);
        });
        return item;
    }

    static List<String> wrap(String text, int width) {
        List<String> lines = new ArrayList<>();
        StringBuilder line = new StringBuilder();
        for (String word : text.split(" ")) {
            if (!line.isEmpty() && line.length() + 1 + word.length() > width) {
                lines.add(line.toString());
                line.setLength(0);
            }
            if (!line.isEmpty()) {
                line.append(' ');
            }
            line.append(word);
        }
        if (!line.isEmpty()) {
            lines.add(line.toString());
        }
        return lines;
    }

    private static List<Component> trimTrailingEmpty(List<Component> lore) {
        List<Component> lines = new ArrayList<>(lore);
        while (!lines.isEmpty() && PlainTextComponentSerializer.plainText().serialize(lines.getLast()).isBlank()) {
            lines.removeLast();
        }
        return lines;
    }
}
