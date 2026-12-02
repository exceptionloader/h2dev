package dev.exceptionloader.flashfishing.contest;

import org.jspecify.annotations.Nullable;

import java.time.DayOfWeek;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeParseException;
import java.time.temporal.TemporalAdjusters;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Optional;

/**
 * Feste Termine wie "SATURDAY 20:00" oder "DAILY 18:30" in einer Zeitzone.
 */
public final class ContestSchedule {

    record Slot(@Nullable DayOfWeek day, LocalTime time) {
    }

    private final List<Slot> slots;
    private final ZoneId zone;
    private final Duration duration;

    private ContestSchedule(List<Slot> slots, ZoneId zone, Duration duration) {
        this.slots = slots;
        this.zone = zone;
        this.duration = duration;
    }

    public static ContestSchedule parse(List<String> entries, ZoneId zone, Duration duration) {
        List<Slot> slots = new ArrayList<>();
        for (String entry : entries) {
            String[] parts = entry.trim().split("\\s+");
            if (parts.length != 2) {
                throw new IllegalArgumentException("Termin '" + entry + "' muss so aussehen: SATURDAY 20:00");
            }
            DayOfWeek day = null;
            if (!parts[0].equalsIgnoreCase("DAILY")) {
                try {
                    day = DayOfWeek.valueOf(parts[0].toUpperCase(Locale.ROOT));
                } catch (IllegalArgumentException e) {
                    throw new IllegalArgumentException("Unbekannter Wochentag in '" + entry + "'");
                }
            }
            try {
                slots.add(new Slot(day, LocalTime.parse(parts[1])));
            } catch (DateTimeParseException e) {
                throw new IllegalArgumentException("Uhrzeit in '" + entry + "' muss HH:mm sein");
            }
        }
        return new ContestSchedule(List.copyOf(slots), zone, duration);
    }

    public ZoneId zone() {
        return zone;
    }

    public Duration duration() {
        return duration;
    }

    public boolean isEmpty() {
        return slots.isEmpty();
    }

    /** Nächster Start, der echt nach {@code now} liegt. */
    public Optional<ZonedDateTime> next(Instant now) {
        ZonedDateTime current = now.atZone(zone);
        ZonedDateTime best = null;
        for (Slot slot : slots) {
            ZonedDateTime candidate = slot.day() == null
                    ? current.with(slot.time())
                    : current.with(TemporalAdjusters.nextOrSame(slot.day())).with(slot.time());
            if (!candidate.isAfter(current)) {
                candidate = slot.day() == null ? candidate.plusDays(1) : candidate.plusWeeks(1);
            }
            candidate = candidate.withSecond(0).withNano(0);
            if (best == null || candidate.isBefore(best)) {
                best = candidate;
            }
        }
        return Optional.ofNullable(best);
    }

    /** Termin, der gerade läuft (Start <= now < Start + Dauer), falls es einen gibt. */
    public Optional<ZonedDateTime> active(Instant now) {
        ZonedDateTime current = now.atZone(zone);
        ZonedDateTime best = null;
        for (Slot slot : slots) {
            ZonedDateTime candidate = slot.day() == null
                    ? current.with(slot.time())
                    : current.with(TemporalAdjusters.previousOrSame(slot.day())).with(slot.time());
            if (candidate.isAfter(current)) {
                candidate = slot.day() == null ? candidate.minusDays(1) : candidate.minusWeeks(1);
            }
            candidate = candidate.withSecond(0).withNano(0);
            boolean running = current.isBefore(candidate.plus(duration));
            if (running && (best == null || candidate.isAfter(best))) {
                best = candidate;
            }
        }
        return Optional.ofNullable(best);
    }
}
