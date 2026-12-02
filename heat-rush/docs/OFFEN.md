# Offene Punkte und Platzhalter

Jeder Platzhalter im Code ist mit `TODO(HR)` markiert und steht hier (siehe
[`ARCHITECTURE.md`](ARCHITECTURE.md), Abschnitt 6). Dazu kommen Lücken ohne Platzhalter im Code, die
bewusst auf einen späteren Meilenstein warten.

## Platzhalter im Code

| Stelle | Was fehlt | Kommt mit |
|---|---|---|
| `apps/game-server/src/systems/arrest.ts`, `arrest()` | Beute des Verhafteten sperren und sicherstellen (`loot.lock`), Prämie buchen (`bounty.onArrest(officer, suspect, kind)`) mit dem Heat zum Zeitpunkt der Verhaftung | M4 |
| `apps/game-server/src/systems/arrest.ts`, `moveToJail()` | Die Zelle ist ein Spawn der Polizei. Die Figur steht dort eingefroren und unverwundbar. Eine echte Zelle in der Polizeiwache fehlt. | M5 |

## Lücken ohne Platzhalter

| Was | Warum noch nicht | Kommt mit |
|---|---|---|
| Ton (Musik, Effekte, Stimmen getrennt regelbar, Prompt 6a). Das Klicken eines leeren Magazins ist bisher nur sichtbar. | Der Client hat noch kein Audio-System | offen, spätestens M5 |
| Countdown bis zum automatischen Wiedereinstieg nach Ablauf der Wartezeit | `SelfState.statusTicks` zählt nur bis „Respawn erlaubt“. Der Bildschirm sagt „sonst steigst du gleich automatisch ein“. | bei Bedarf, Protokoll unverändert |
| Heat-System nach Prompt Kapitel 6 (Zeugen, Kameras, Einsatzzuteilung) | M2 hat nur die Vorstufe `wanted` | M4 |
| Angriffe unter Räubern auf Träger heißer Beute (Prompt Kapitel 3) | Beute gibt es erst ab M4. Bis dahin wirkt kein Treffer auf die eigene Seite. | M4 |
| Bei einer Verhaftung nach Ergeben, gefolgt von einem Rauswurf in der 1 Sekunde Handschellen, stellt lifecycle 45 statt 20 Sekunden Zelle wieder her | lifecycle kennt den Grund der Verhaftung erst ab Jailed | bei Gelegenheit |
| Wächter gegen unsichtbaren Schaden (Prompt 8.4) | In M2 sieht jeder jeden | M3 |
| Auswertung der Schuss-Datensätze (Rückstoß-Ausgleich, Zielwinkel-Sprünge, Sicht-Tick-Abweichungen) | Verhaltensanalyse | M7 |
| Telemetrie-Ereignis `events_dropped` einmal pro Client und Tick | Im 80-Spieler-Gefecht rund 80 Zeilen pro Tick. Zusammenfassen oder an der Wurzel beheben (Interest Management) | M3 |
| Eigene Spur nach einem Waffenwechsel bei sehr hoher Latenz | Die kosmetische Vorhersage wartet auf den vom Server bestätigten Slot | bei Bedarf |
