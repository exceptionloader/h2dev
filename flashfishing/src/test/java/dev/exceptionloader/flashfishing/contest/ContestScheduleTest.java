package dev.exceptionloader.flashfishing.contest;

import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ContestScheduleTest {

    private static final ZoneId BERLIN = ZoneId.of("Europe/Berlin");

    private final ContestSchedule schedule = ContestSchedule.parse(
            List.of("WEDNESDAY 19:00", "SATURDAY 20:00"), BERLIN, Duration.ofMinutes(30));

    private static Instant at(String dateTime) {
        return ZonedDateTime.of(LocalDateTime.parse(dateTime), BERLIN).toInstant();
    }

    @Test
    void nextPicksTheClosestSlot() {
        // Mittwoch, 2.12.2026, 12 Uhr
        ZonedDateTime next = schedule.next(at("2026-12-02T12:00")).orElseThrow();
        assertEquals(at("2026-12-02T19:00"), next.toInstant());

        // Mittwoch nach dem Start -> Samstag
        next = schedule.next(at("2026-12-02T19:00")).orElseThrow();
        assertEquals(at("2026-12-05T20:00"), next.toInstant());

        // Sonntag -> nächster Mittwoch
        next = schedule.next(at("2026-12-06T10:00")).orElseThrow();
        assertEquals(at("2026-12-09T19:00"), next.toInstant());
    }

    @Test
    void activeWhileRunning() {
        assertFalse(schedule.active(at("2026-12-02T18:59")).isPresent());
        assertEquals(at("2026-12-02T19:00"), schedule.active(at("2026-12-02T19:00")).orElseThrow().toInstant());
        assertEquals(at("2026-12-02T19:00"), schedule.active(at("2026-12-02T19:29")).orElseThrow().toInstant());
        assertFalse(schedule.active(at("2026-12-02T19:30")).isPresent());
    }

    @Test
    void dailyAcrossMidnight() {
        ContestSchedule daily = ContestSchedule.parse(List.of("DAILY 23:50"), BERLIN, Duration.ofMinutes(20));
        assertTrue(daily.active(at("2026-12-03T00:05")).isPresent());
        assertEquals(at("2026-12-02T23:50"), daily.active(at("2026-12-03T00:05")).orElseThrow().toInstant());
        assertEquals(at("2026-12-03T23:50"), daily.next(at("2026-12-03T00:05")).orElseThrow().toInstant());
    }

    @Test
    void handlesDaylightSaving() {
        // Zeitumstellung am 28.03.2027, 20 Uhr bleibt 20 Uhr Ortszeit
        ContestSchedule sunday = ContestSchedule.parse(List.of("SUNDAY 20:00"), BERLIN, Duration.ofMinutes(30));
        ZonedDateTime next = sunday.next(at("2027-03-27T12:00")).orElseThrow();
        assertEquals(20, next.getHour());
        assertEquals(28, next.getDayOfMonth());
    }

    @Test
    void rejectsGarbage() {
        assertThrows(IllegalArgumentException.class,
                () -> ContestSchedule.parse(List.of("SAMSTAG 20:00"), BERLIN, Duration.ofMinutes(30)));
        assertThrows(IllegalArgumentException.class,
                () -> ContestSchedule.parse(List.of("SATURDAY 8pm"), BERLIN, Duration.ofMinutes(30)));
        assertTrue(ContestSchedule.parse(List.of(), BERLIN, Duration.ofMinutes(30)).next(Instant.now()).isEmpty());
    }
}
