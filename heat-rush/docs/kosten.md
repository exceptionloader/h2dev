# Kosten: Rechnung aus Messwerten

Stand: M5 (Port Solano mit Fahrzeugen und NPC-Verkehr). Die Preise eines Anbieters stehen hier
bewusst nicht: Sie hängen an der Wahl des Hosters (Entscheidung M8-13). Eingesetzt werden die
Messwerte aus [`M5.md`](M5.md); die Preise setzt der Auftraggeber ein. M7 ergänzt Objektspeicher und
Auswertung, M8 die Kosten pro Spielerstunde in Produktion.

## Messwerte (Build-Maschine, 4 Kerne Intel Xeon 2,1 GHz)

| Größe | Wert | Quelle |
|---|---|---|
| Bytes an einen Client (Snapshots und Ereignisse), Mittel | 7,1 kB/s (48 Bots), 8,8 kB/s (80) | `load-drive.test.ts` |
| Bytes an einen Client, höchstens | 8,5 kB/s (48), 11,2 kB/s (80) | `load-drive.test.ts` |
| Hartes Budget pro Client | 30 kB/s | Entwurf 1.3 |
| Rechenzeit Haupt-Thread pro Tick, Mittel | 11,5 ms (48 Bots), 20,4 ms (80) bei 30 Ticks/s | `load-drive.test.ts` |
| Worker der Sichtbarkeit, p99 pro Durchlauf | 4,3 ms (48), 8,0 ms (80) | `load-drive.test.ts` |
| Spieler pro Shard (Empfehlung) | 48 (`MAX_PLAYERS`) | [`M5.md`](M5.md) |
| Download beim ersten Start (gzip) | 2,40 MB bis „spielbar“ | `pnpm perf:size` |

## Rechnung

**Ausgehender Verkehr pro Spielerstunde:** 7,1 kB/s × 3.600 s ≈ **25,6 MB** (Mittel mit 48 Bots), im
ungünstigsten gemessenen Fall 11,2 kB/s × 3.600 s ≈ 40,3 MB. Dazu einmal pro Gerät der Download des
Clients (2,4 MB gzip, danach aus dem Cache des Browsers) und eingehend die Eingaben (eine kleine
Nachricht pro Tick, nicht gemessen).

**Verkehr pro voller Shard-Stunde (48 Spieler):** 48 × 25,6 MB ≈ **1,23 GB**.

**Rechenzeit pro Shard:** Der Haupt-Thread rechnet im Mittel 11,5 ms von 33,3 ms pro Tick, also gut ein
Drittel eines Kerns; der Worker der Sichtbarkeit belegt einen zweiten Kern zu einem kleinen Teil
(p99 4,3 ms pro Durchlauf). Ein Shard braucht damit **2 Kerne** (einen davon zu einem Drittel
ausgelastet). Den Arbeitsspeicher pro Shard misst M8 (hier nicht gemessen).
Auf der Build-Maschine reißt der Haupt-Thread das Ziel von 10 ms schon mit 48 Spielern knapp: Auf
Produktions-Hardware neu messen (M8), bevor zwei Shards einen Kern teilen.

**Kosten pro Spielerstunde** = (Preis pro Kern-Stunde × 2 + Preis pro GB × 1,23) ÷ 48 ÷ Auslastung.

| Platzhalter | Einsetzen |
|---|---|
| Preis pro Kern-Stunde | aus dem Angebot des Hosters |
| Preis pro GB ausgehend (0 bei Pauschal-Traffic) | aus dem Angebot des Hosters |
| Auslastung (Anteil belegter Plätze im Mittel) | aus dem Betrieb, zu Beginn vorsichtig 0,5 |

Datenbank, API und Bot laufen je einmal pro Region und verteilen sich auf alle Shards; ihre Kosten
kommen mit M7 und M8 dazu.
