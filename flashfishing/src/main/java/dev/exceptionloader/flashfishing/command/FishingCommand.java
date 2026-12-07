package dev.exceptionloader.flashfishing.command;

import com.mojang.brigadier.Command;
import com.mojang.brigadier.arguments.DoubleArgumentType;
import com.mojang.brigadier.arguments.IntegerArgumentType;
import com.mojang.brigadier.arguments.StringArgumentType;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import com.mojang.brigadier.context.CommandContext;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import com.mojang.brigadier.tree.LiteralCommandNode;
import dev.exceptionloader.flashfishing.FlashFishing;
import dev.exceptionloader.flashfishing.Perms;
import dev.exceptionloader.flashfishing.angler.AnglerProfile;
import dev.exceptionloader.flashfishing.config.Lang;
import dev.exceptionloader.flashfishing.config.Messages;
import dev.exceptionloader.flashfishing.contest.ContestMode;
import dev.exceptionloader.flashfishing.fish.CatchTable;
import dev.exceptionloader.flashfishing.fish.FishData;
import dev.exceptionloader.flashfishing.fish.FishType;
import dev.exceptionloader.flashfishing.menu.FishBookMenu;
import dev.exceptionloader.flashfishing.menu.SellMenu;
import dev.exceptionloader.flashfishing.storage.AnglerStore;
import dev.exceptionloader.flashfishing.storage.Database;
import dev.exceptionloader.flashfishing.util.Formats;
import io.papermc.paper.command.brigadier.CommandSourceStack;
import io.papermc.paper.command.brigadier.Commands;
import io.papermc.paper.command.brigadier.argument.ArgumentTypes;
import io.papermc.paper.command.brigadier.argument.resolvers.selector.PlayerSelectorArgumentResolver;
import net.kyori.adventure.text.minimessage.tag.resolver.Placeholder;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;
import org.bukkit.inventory.ItemStack;
import org.jspecify.annotations.Nullable;

import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ThreadLocalRandom;

/**
 * /angeln (/fischbuch, /fishing). Unterbefehle gibt es auf Deutsch und Englisch.
 */
public final class FishingCommand {

    private final FlashFishing plugin;
    private volatile CompletableFuture<List<AnglerStore.TopEntry>> topCache;
    private volatile long topCachedAt;

    private FishingCommand(FlashFishing plugin) {
        this.plugin = plugin;
    }

    public static void register(FlashFishing plugin, Commands commands) {
        commands.register(new FishingCommand(plugin).build(),
                "Fischbuch, Fische verkaufen und Angelwettbewerb",
                List.of("fischbuch", "fishing"));
    }

    private LiteralCommandNode<CommandSourceStack> build() {
        LiteralArgumentBuilder<CommandSourceStack> root = Commands.literal("angeln")
                .requires(source -> source.getSender().hasPermission(Perms.USE))
                .executes(this::openBook);

        for (String name : List.of("verkaufen", "sell")) {
            root.then(Commands.literal(name)
                    .requires(source -> source.getSender().hasPermission(Perms.SELL))
                    .executes(this::openSell));
        }
        root.then(Commands.literal("top").executes(this::top));
        for (String name : List.of("wettbewerb", "contest")) {
            root.then(Commands.literal(name).executes(ctx -> {
                plugin.contests().sendStatus(ctx.getSource().getSender());
                return Command.SINGLE_SUCCESS;
            }));
        }
        root.then(admin());
        return root.build();
    }

    private LiteralArgumentBuilder<CommandSourceStack> admin() {
        LiteralArgumentBuilder<CommandSourceStack> admin = Commands.literal("admin")
                .requires(source -> source.getSender().hasPermission(Perms.ADMIN));

        admin.then(Commands.literal("reload").executes(ctx -> {
            CommandSender sender = ctx.getSource().getSender();
            String error = plugin.reload();
            if (error == null) {
                plugin.messages().send(sender, "admin.reloaded");
            } else {
                plugin.messages().send(sender, "admin.reload-failed", Placeholder.unparsed("error", error));
            }
            return Command.SINGLE_SUCCESS;
        }));

        for (String name : List.of("wettbewerb", "contest")) {
            admin.then(Commands.literal(name)
                    .then(Commands.literal("start")
                            .executes(ctx -> startContest(ctx, defaultMinutes(), null))
                            .then(Commands.argument("minuten", IntegerArgumentType.integer(1, 24 * 60))
                                    .executes(ctx -> startContest(ctx, IntegerArgumentType.getInteger(ctx, "minuten"), null))
                                    .then(Commands.argument("modus", StringArgumentType.word())
                                            .suggests((ctx, builder) -> {
                                                builder.suggest("points");
                                                builder.suggest("species");
                                                return builder.buildFuture();
                                            })
                                            .executes(ctx -> startContest(ctx,
                                                    IntegerArgumentType.getInteger(ctx, "minuten"),
                                                    StringArgumentType.getString(ctx, "modus"))))))
                    .then(Commands.literal("stop").executes(ctx -> {
                        plugin.contests().stopNow(ctx.getSource().getSender());
                        return Command.SINGLE_SUCCESS;
                    })));
        }

        admin.then(Commands.literal("give")
                .then(Commands.argument("spieler", ArgumentTypes.player())
                        .then(Commands.argument("fisch", StringArgumentType.word())
                                .suggests((ctx, builder) -> {
                                    String typed = builder.getRemainingLowerCase();
                                    for (FishType type : plugin.fish().all()) {
                                        if (type.id().startsWith(typed)) {
                                            builder.suggest(type.id());
                                        }
                                    }
                                    return builder.buildFuture();
                                })
                                .executes(ctx -> give(ctx, null))
                                .then(Commands.argument("cm", DoubleArgumentType.doubleArg(0.1))
                                        .executes(ctx -> give(ctx, DoubleArgumentType.getDouble(ctx, "cm")))))));
        return admin;
    }

    private int openBook(CommandContext<CommandSourceStack> ctx) {
        Player player = player(ctx);
        if (player == null) {
            return 0;
        }
        AnglerProfile profile = plugin.profiles().get(player.getUniqueId());
        if (profile == null) {
            plugin.messages().send(player, "catch.not-loaded");
            return 0;
        }
        player.getScheduler().run(plugin, task -> new FishBookMenu(plugin, player, profile).open(), null);
        return Command.SINGLE_SUCCESS;
    }

    private int openSell(CommandContext<CommandSourceStack> ctx) {
        Player player = player(ctx);
        if (player == null) {
            return 0;
        }
        player.getScheduler().run(plugin, task -> new SellMenu(plugin, player).open(), null);
        return Command.SINGLE_SUCCESS;
    }

    private int top(CommandContext<CommandSourceStack> ctx) {
        CommandSender sender = ctx.getSource().getSender();
        Messages messages = plugin.messages();
        Lang lang = messages.lang(sender);
        topList().whenComplete((top, error) -> {
            if (error != null) {
                plugin.getLogger().warning("Rangliste fehlgeschlagen: " + Database.rootMessage(error));
                messages.send(sender, "top.failed");
                return;
            }
            if (top.isEmpty()) {
                messages.send(sender, "top.empty");
                return;
            }
            messages.send(sender, "top.header");
            int place = 1;
            for (AnglerStore.TopEntry entry : top) {
                sender.sendMessage(messages.get(lang, "top.line",
                        Placeholder.unparsed("place", String.valueOf(place++)),
                        Placeholder.unparsed("player", entry.name()),
                        Placeholder.unparsed("level", String.valueOf(plugin.settings().leveling().level(entry.xp()))),
                        Placeholder.unparsed("catches", Formats.whole(entry.catches(), lang))));
            }
        });
        return Command.SINGLE_SUCCESS;
    }

    // Die Rangliste ändert sich nicht sekündlich, und so kann niemand den DB-Thread mit /angeln top zuspammen
    private CompletableFuture<List<AnglerStore.TopEntry>> topList() {
        long now = System.currentTimeMillis();
        CompletableFuture<List<AnglerStore.TopEntry>> cached = topCache;
        if (cached != null && now - topCachedAt < 30_000 && !cached.isCompletedExceptionally()) {
            return cached;
        }
        topCachedAt = now;
        topCache = plugin.anglers().top(10);
        return topCache;
    }

    private int startContest(CommandContext<CommandSourceStack> ctx, int minutes, @Nullable String rawMode) {
        ContestMode mode = null;
        if (rawMode != null) {
            try {
                mode = ContestMode.valueOf(rawMode.toUpperCase(Locale.ROOT));
            } catch (IllegalArgumentException e) {
                plugin.messages().send(ctx.getSource().getSender(), "admin.unknown-mode",
                        Placeholder.unparsed("mode", rawMode));
                return 0;
            }
        }
        plugin.contests().startNow(minutes, mode, ctx.getSource().getSender());
        return Command.SINGLE_SUCCESS;
    }

    private int defaultMinutes() {
        return (int) plugin.settings().contest().duration().toMinutes();
    }

    private int give(CommandContext<CommandSourceStack> ctx, @Nullable Double requestedSize) throws CommandSyntaxException {
        CommandSender sender = ctx.getSource().getSender();
        List<Player> targets = ctx.getArgument("spieler", PlayerSelectorArgumentResolver.class).resolve(ctx.getSource());
        if (targets.isEmpty()) {
            return 0;
        }
        Player target = targets.getFirst();

        String id = StringArgumentType.getString(ctx, "fisch").toLowerCase(Locale.ROOT);
        FishType type = plugin.fish().get(id);
        if (type == null) {
            plugin.messages().send(sender, "admin.unknown-fish", Placeholder.unparsed("id", id));
            return 0;
        }

        double size = requestedSize != null
                ? Math.clamp(Math.round(requestedSize * 10) / 10.0, type.minSize(), type.maxSize())
                : CatchTable.size(type.minSize(), type.maxSize(), plugin.settings().catching().sizeSkew(), ThreadLocalRandom.current());
        FishData data = new FishData(UUID.randomUUID(), type.id(), size, target.getUniqueId(), target.getName(),
                System.currentTimeMillis());

        // erst in der Datenbank eintragen, dann das Item rausgeben
        plugin.anglers().registerCatch(new AnglerStore.CatchRecord(data.catchId(), target.getUniqueId(), type.id(),
                size, data.caughtAt())).whenComplete((ignored, error) -> {
            if (error != null) {
                plugin.messages().send(sender, "admin.give-failed",
                        Placeholder.unparsed("error", Database.rootMessage(error)));
                return;
            }
            target.getScheduler().run(plugin, task -> {
                Lang lang = plugin.messages().lang(target);
                ItemStack item = plugin.items().create(type, data, lang);
                target.getInventory().addItem(item).values()
                        .forEach(rest -> target.getWorld().dropItem(target.getLocation(), rest));
            }, null);

            Lang senderLang = plugin.messages().lang(sender);
            sender.sendMessage(plugin.messages().get(senderLang, "admin.given",
                    Placeholder.unparsed("player", target.getName()),
                    Placeholder.unparsed("article", type.text(senderLang).article()),
                    Placeholder.component("fish", plugin.items().name(type, senderLang)),
                    Placeholder.unparsed("size", Formats.decimal(size, senderLang))));
        });
        return Command.SINGLE_SUCCESS;
    }

    private @Nullable Player player(CommandContext<CommandSourceStack> ctx) {
        CommandSourceStack source = ctx.getSource();
        if (source.getExecutor() instanceof Player player) {
            return player;
        }
        plugin.messages().send(source.getSender(), "general.player-only");
        return null;
    }
}
