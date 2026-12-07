package dev.exceptionloader.flashfishing.contest;

import dev.exceptionloader.flashfishing.FlashFishing;
import dev.exceptionloader.flashfishing.Perms;
import dev.exceptionloader.flashfishing.config.Lang;
import dev.exceptionloader.flashfishing.config.Messages;
import dev.exceptionloader.flashfishing.config.Settings;
import dev.exceptionloader.flashfishing.fish.CatchTable;
import dev.exceptionloader.flashfishing.fish.FishType;
import dev.exceptionloader.flashfishing.storage.ContestStore;
import dev.exceptionloader.flashfishing.storage.Database;
import dev.exceptionloader.flashfishing.util.Formats;
import io.papermc.paper.threadedregions.scheduler.ScheduledTask;
import net.kyori.adventure.bossbar.BossBar;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.minimessage.tag.resolver.Placeholder;
import net.kyori.adventure.text.minimessage.tag.resolver.TagResolver;
import org.bukkit.Bukkit;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;
import org.bukkit.plugin.IllegalPluginAccessException;
import org.jspecify.annotations.Nullable;

import java.time.Instant;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Queue;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ThreadLocalRandom;

/**
 * Startet und beendet Wettbewerbe. Alles, was den Zustand ändert (Start, Ende, Ankündigungen),
 * läuft auf dem globalen Region-Thread. Fänge kommen von den Region-Threads der Spieler rein
 * und landen in der ConcurrentHashMap des Wettbewerbs.
 */
public final class ContestManager {

    private static final int SHOWN_PLACES = 3;

    private final FlashFishing plugin;
    private final ContestStore store;
    private final Map<UUID, BossBar> bars = new ConcurrentHashMap<>();
    private final Set<String> announced = ConcurrentHashMap.newKeySet();

    /** Ein beendeter Wettbewerb mit allem, was zum Speichern und Auszahlen nötig ist. */
    private record Result(Contest contest, List<Contest.Entry> ranking, long endedAt, Map<Integer, Settings.Reward> rewards) {
    }

    // Speichern ist gescheitert, tick() versucht es nochmal (danach höchstens einmal pro Minute)
    private final Queue<Result> unsaved = new ConcurrentLinkedQueue<>();
    // gespeichert, aber noch nicht ausgezahlt (wird beim Herunterfahren notfalls direkt erledigt)
    private final Queue<Result> unpaid = new ConcurrentLinkedQueue<>();
    private long nextRetry;

    private volatile @Nullable Contest current;
    private volatile boolean ready;
    private volatile long lastStart;
    // Ende des letzten Wettbewerbs: ein geplanter Termin, der in einen manuellen fällt, wird übersprungen
    private volatile long lastEnd;
    private ScheduledTask ticker;

    public ContestManager(FlashFishing plugin, ContestStore store) {
        this.plugin = plugin;
        this.store = store;
    }

    public void start() {
        ticker = Bukkit.getGlobalRegionScheduler().runAtFixedRate(plugin, task -> tick(), 20L, 20L);

        // erst schauen, ob vor dem Neustart noch ein Wettbewerb lief
        store.loadState().whenComplete((state, error) -> Bukkit.getGlobalRegionScheduler().execute(plugin, () -> {
            if (error != null) {
                plugin.getLogger().severe("Wettbewerbe konnten nicht geladen werden: " + Database.rootMessage(error));
                lastStart = System.currentTimeMillis();
                lastEnd = lastStart;
                ready = true;
                return;
            }
            lastStart = state.lastStart();
            lastEnd = state.lastEnd();
            long now = System.currentTimeMillis();
            List<Contest> open = state.open();
            for (int i = 0; i < open.size(); i++) {
                Contest contest = open.get(i);
                boolean newest = i == open.size() - 1;
                if (newest && now < contest.endsAt()) {
                    current = contest;
                    plugin.getLogger().info("Laufender Wettbewerb wird fortgesetzt (" + contest.participants() + " Teilnehmer)");
                } else {
                    // während der Downtime abgelaufen, oder ein älterer, der nie gespeichert werden konnte
                    finish(contest, now);
                }
            }
            ready = true;
        }));
    }

    public void shutdown() {
        if (ticker != null) {
            ticker.cancel();
        }
        for (Map.Entry<UUID, BossBar> entry : bars.entrySet()) {
            Player player = Bukkit.getPlayer(entry.getKey());
            if (player != null) {
                try {
                    player.hideBossBar(entry.getValue());
                } catch (RuntimeException ignored) {
                    // Server fährt runter
                }
            }
        }
        bars.clear();
    }

    private void tick() {
        if (!ready) {
            return;
        }
        long now = System.currentTimeMillis();
        if (!unsaved.isEmpty() && now >= nextRetry) {
            nextRetry = now + 60_000;
            List<Result> retry = new ArrayList<>();
            for (Result result; (result = unsaved.poll()) != null; ) {
                retry.add(result);
            }
            retry.forEach(this::save);
        }

        Contest contest = current;
        if (contest != null) {
            if (now >= contest.endsAt()) {
                finish(contest, now);
            } else if (plugin.settings().contest().bossbar()) {
                updateBars(contest, now);
            }
            return;
        }

        Settings.ContestSettings settings = plugin.settings().contest();
        if (!settings.enabled() || settings.schedule().isEmpty()) {
            return;
        }
        Instant instant = Instant.ofEpochMilli(now);
        Optional<ZonedDateTime> active = settings.schedule().active(instant);
        if (active.isPresent()) {
            long start = active.get().toInstant().toEpochMilli();
            if (start > lastStart && start >= lastEnd) {
                begin(start, start + settings.duration().toMillis(), randomMode(settings));
                return;
            }
        }
        settings.schedule().next(instant).ifPresent(next -> announce(next, now));
    }

    private void announce(ZonedDateTime next, long now) {
        long remaining = next.toInstant().toEpochMilli() - now;
        for (int minutes : plugin.settings().contest().announceBefore()) {
            long mark = minutes * 60_000L;
            // nur innerhalb der Minute davor, sonst kommt nach einem Neustart "in 15 Minuten" obwohl es 3 sind
            if (remaining <= mark && remaining > mark - 60_000L && announced.add(next.toEpochSecond() + ":" + minutes)) {
                String key = minutes == 1 ? "contest.announce-one" : "contest.announce-many";
                plugin.messages().broadcast(key, lang -> Placeholder.unparsed("minutes", String.valueOf(minutes)));
            }
        }
    }

    private ContestMode randomMode(Settings.ContestSettings settings) {
        List<ContestMode> modes = settings.modes();
        return modes.get(ThreadLocalRandom.current().nextInt(modes.size()));
    }

    /** Muss auf dem globalen Region-Thread laufen. */
    private void begin(long startsAt, long endsAt, ContestMode mode) {
        String target = null;
        if (mode == ContestMode.SPECIES) {
            List<String> pool = plugin.settings().contest().speciesPool().stream()
                    .filter(id -> plugin.fish().get(id) != null)
                    .toList();
            if (pool.isEmpty()) {
                mode = ContestMode.POINTS;
            } else {
                target = pool.get(ThreadLocalRandom.current().nextInt(pool.size()));
            }
        }

        Contest contest = new Contest(startsAt, endsAt, mode, target);
        current = contest;
        lastStart = startsAt;
        announced.clear();
        store.create(contest);

        ZonedDateTime end = Instant.ofEpochMilli(endsAt).atZone(plugin.settings().contest().schedule().zone());
        FishType targetType = target != null ? plugin.fish().get(target) : null;
        if (targetType != null) {
            plugin.messages().broadcast("contest.start-species", lang -> TagResolver.resolver(
                    Placeholder.component("fish", plugin.items().name(targetType, lang)),
                    Placeholder.unparsed("end", clock(end, lang))));
        } else {
            plugin.messages().broadcast("contest.start-points",
                    lang -> Placeholder.unparsed("end", clock(end, lang)));
        }
    }

    /** Muss auf dem globalen Region-Thread laufen. */
    private void finish(Contest contest, long now) {
        if (current == contest) {
            current = null;
        }
        hideBars();

        List<Contest.Entry> ranking = contest.ranking();
        long endedAt = Math.min(now, contest.endsAt());
        lastStart = Math.max(lastStart, contest.startsAt());
        lastEnd = Math.max(lastEnd, endedAt);

        Messages messages = plugin.messages();
        Settings.ContestSettings settings = plugin.settings().contest();
        boolean prizes = ranking.size() >= settings.minParticipants();

        save(new Result(contest, ranking, endedAt, prizes ? settings.rewards() : Map.of()));

        if (ranking.isEmpty()) {
            messages.broadcast("contest.end-empty", lang -> TagResolver.empty());
            return;
        }

        messages.broadcast("contest.end-header", lang -> TagResolver.empty());
        for (int i = 0; i < Math.min(SHOWN_PLACES, ranking.size()); i++) {
            Contest.Entry entry = ranking.get(i);
            int place = i + 1;
            messages.broadcast("contest.line", lang -> lineTags(contest, entry, place, lang));
        }
        for (int i = 0; i < ranking.size(); i++) {
            Player player = Bukkit.getPlayer(ranking.get(i).player());
            if (player != null) {
                messages.send(player, "contest.end-own", Placeholder.unparsed("place", String.valueOf(i + 1)));
            }
        }
        if (!prizes) {
            messages.broadcast("contest.end-too-few", lang -> TagResolver.empty());
        }
    }

    /**
     * Erst "abgeschlossen" speichern, dann auszahlen. Klappt das Speichern nicht, versucht tick() es
     * gleich nochmal und danach jede Minute, und nach einem Neustart wertet start() alle offenen Wettbewerbe aus.
     * Lieber später als doppelt.
     */
    private void save(Result result) {
        store.finish(result.contest(), result.ranking(), result.endedAt()).whenComplete((ignored, error) -> {
            if (error != null) {
                plugin.getLogger().severe("Wettbewerb konnte nicht abgeschlossen werden (" + Database.rootMessage(error)
                        + "). Wird wiederholt, die Preise gibt es erst danach.");
                unsaved.add(result);
                return;
            }
            unpaid.add(result);
            try {
                Bukkit.getGlobalRegionScheduler().execute(plugin, this::payOut);
            } catch (IllegalPluginAccessException e) {
                // Plugin fährt gerade runter, flushPayouts() aus onDisable übernimmt
            }
        });
    }

    private void payOut() {
        for (Result result; (result = unpaid.poll()) != null; ) {
            for (int i = 0; i < result.ranking().size(); i++) {
                Settings.Reward reward = result.rewards().get(i + 1);
                if (reward != null) {
                    pay(result.ranking().get(i), i + 1, reward);
                }
            }
        }
    }

    /** Aus onDisable, nachdem die Datenbank-Warteschlange abgearbeitet ist. */
    public void flushPayouts() {
        try {
            payOut();
        } catch (RuntimeException e) {
            plugin.getLogger().severe("Preise konnten beim Herunterfahren nicht ausgezahlt werden: " + e.getMessage());
        }
        for (Result result : unsaved) {
            plugin.getLogger().warning("Wettbewerb vom " + Instant.ofEpochMilli(result.contest().startsAt())
                    + " ist noch nicht gespeichert und wird beim nächsten Start ausgewertet.");
        }
    }

    private void pay(Contest.Entry entry, int place, Settings.Reward reward) {
        if (reward.money() > 0 && plugin.economy().deposit(Bukkit.getOfflinePlayer(entry.player()), reward.money())) {
            Player player = Bukkit.getPlayer(entry.player());
            if (player != null) {
                plugin.messages().send(player, "contest.reward",
                        Placeholder.unparsed("place", String.valueOf(place)),
                        Placeholder.unparsed("money", plugin.economy().format(reward.money())));
            }
        }
        for (String command : reward.commands()) {
            Bukkit.dispatchCommand(Bukkit.getConsoleSender(), command.replace("%player%", entry.name()));
        }
    }

    /** Wird vom Region-Thread des Spielers aufgerufen. */
    public void onCatch(Player player, FishType type, double size, long now) {
        Contest contest = current;
        if (contest == null || now >= contest.endsAt()) {
            return;
        }
        double value;
        if (contest.mode() == ContestMode.POINTS) {
            double points = plugin.settings().rarity(type.rarity()).contestPoints();
            value = CatchTable.contestPoints(points, type.relativeSize(size));
        } else if (type.id().equals(contest.targetFish())) {
            value = size;
        } else {
            return;
        }
        Contest.Entry entry = contest.record(player.getUniqueId(), player.getName(), value, now);
        store.saveEntry(contest, entry);
    }

    private void updateBars(Contest contest, long now) {
        List<Contest.Entry> ranking = contest.ranking();
        Map<UUID, Integer> places = new HashMap<>();
        for (int i = 0; i < ranking.size(); i++) {
            places.put(ranking.get(i).player(), i + 1);
        }
        float progress = (float) Math.clamp((contest.endsAt() - now) / (double) (contest.endsAt() - contest.startsAt()), 0.0, 1.0);
        String time = Formats.duration(contest.endsAt() - now);

        for (Player player : Bukkit.getOnlinePlayers()) {
            if (!player.hasPermission(Perms.USE)) {
                continue;
            }
            Integer place = places.get(player.getUniqueId());
            // Bossbars nur auf dem Thread des Spielers anfassen
            player.getScheduler().run(plugin, task -> showBar(player, contest, place, time, progress), null);
        }
    }

    private void showBar(Player player, Contest contest, @Nullable Integer place, String time, float progress) {
        if (current != contest) {
            return;
        }
        Messages messages = plugin.messages();
        Lang lang = messages.lang(player);
        TagResolver tags = TagResolver.resolver(
                Placeholder.unparsed("time", time),
                Placeholder.unparsed("place", place != null ? String.valueOf(place) : "-"),
                targetTag(contest, lang));
        Component name = messages.get(lang, contest.mode() == ContestMode.SPECIES ? "contest.bossbar-species" : "contest.bossbar-points", tags);

        BossBar bar = bars.computeIfAbsent(player.getUniqueId(), uuid -> {
            BossBar created = BossBar.bossBar(name, progress, BossBar.Color.YELLOW, BossBar.Overlay.PROGRESS);
            player.showBossBar(created);
            return created;
        });
        bar.name(name);
        bar.progress(progress);

        // falls der Wettbewerb genau jetzt auf dem globalen Thread beendet wurde
        if (current != contest) {
            bars.remove(player.getUniqueId(), bar);
            player.hideBossBar(bar);
        }
    }

    private void hideBars() {
        for (Map.Entry<UUID, BossBar> entry : bars.entrySet()) {
            Player player = Bukkit.getPlayer(entry.getKey());
            BossBar bar = entry.getValue();
            if (player != null) {
                player.getScheduler().run(plugin, task -> player.hideBossBar(bar), null);
            }
        }
        bars.clear();
    }

    public void forget(UUID player) {
        bars.remove(player);
    }

    /** /angeln wettbewerb */
    public void sendStatus(CommandSender sender) {
        Messages messages = plugin.messages();
        Lang lang = messages.lang(sender);
        Contest contest = current;

        if (contest == null) {
            Optional<ZonedDateTime> next = next();
            if (next.isEmpty()) {
                messages.send(sender, "contest.status-none");
                return;
            }
            DateTimeFormatter format = DateTimeFormatter.ofPattern(messages.raw(lang, "contest.date-format"), lang.locale());
            messages.send(sender, "contest.status-next", Placeholder.unparsed("date", format.format(next.get())));
            return;
        }

        String time = Formats.duration(contest.endsAt() - System.currentTimeMillis());
        String key = contest.mode() == ContestMode.SPECIES ? "contest.status-species" : "contest.status-points";
        messages.send(sender, key, Placeholder.unparsed("time", time), targetTag(contest, lang));

        List<Contest.Entry> ranking = contest.ranking();
        if (ranking.isEmpty()) {
            messages.send(sender, "contest.status-nobody");
            return;
        }
        for (int i = 0; i < Math.min(SHOWN_PLACES, ranking.size()); i++) {
            sender.sendMessage(messages.get(lang, "contest.line", lineTags(contest, ranking.get(i), i + 1, lang)));
        }
        if (sender instanceof Player player) {
            for (int i = 0; i < ranking.size(); i++) {
                Contest.Entry entry = ranking.get(i);
                if (entry.player().equals(player.getUniqueId())) {
                    messages.send(sender, "contest.status-own",
                            Placeholder.unparsed("place", String.valueOf(i + 1)),
                            Placeholder.component("score", score(contest, entry, lang)));
                    break;
                }
            }
        }
    }

    /** Für den Admin-Befehl. Ergebnis kommt über den Callback, weil es auf dem globalen Thread läuft. */
    public void startNow(int minutes, @Nullable ContestMode mode, CommandSender sender) {
        Bukkit.getGlobalRegionScheduler().execute(plugin, () -> {
            if (current != null) {
                plugin.messages().send(sender, "admin.contest-running");
                return;
            }
            long now = System.currentTimeMillis();
            begin(now, now + minutes * 60_000L, mode != null ? mode : randomMode(plugin.settings().contest()));
            plugin.messages().send(sender, "admin.contest-started");
        });
    }

    public void stopNow(CommandSender sender) {
        Bukkit.getGlobalRegionScheduler().execute(plugin, () -> {
            Contest contest = current;
            if (contest == null) {
                plugin.messages().send(sender, "admin.contest-not-running");
                return;
            }
            finish(contest, System.currentTimeMillis());
            plugin.messages().send(sender, "admin.contest-stopped");
        });
    }

    public @Nullable Contest current() {
        return current;
    }

    public Optional<ZonedDateTime> next() {
        Settings.ContestSettings settings = plugin.settings().contest();
        if (!settings.enabled()) {
            return Optional.empty();
        }
        return settings.schedule().next(Instant.now());
    }

    public int placeOf(Contest contest, UUID player) {
        List<Contest.Entry> ranking = contest.ranking();
        for (int i = 0; i < ranking.size(); i++) {
            if (ranking.get(i).player().equals(player)) {
                return i + 1;
            }
        }
        return -1;
    }

    private String clock(ZonedDateTime time, Lang lang) {
        return DateTimeFormatter.ofPattern(plugin.messages().raw(lang, "contest.time-format"), lang.locale()).format(time);
    }

    private TagResolver lineTags(Contest contest, Contest.Entry entry, int place, Lang lang) {
        return TagResolver.resolver(
                Placeholder.unparsed("place", String.valueOf(place)),
                Placeholder.unparsed("player", entry.name()),
                Placeholder.component("score", score(contest, entry, lang)));
    }

    private Component score(Contest contest, Contest.Entry entry, Lang lang) {
        String key = contest.mode() == ContestMode.SPECIES ? "contest.score-species" : "contest.score-points";
        return plugin.messages().get(lang, key, Placeholder.unparsed("score", Formats.decimal(entry.score(), lang)));
    }

    private TagResolver targetTag(Contest contest, Lang lang) {
        FishType target = contest.targetFish() != null ? plugin.fish().get(contest.targetFish()) : null;
        if (target == null) {
            return TagResolver.empty();
        }
        return Placeholder.component("fish", plugin.items().name(target, lang));
    }
}
