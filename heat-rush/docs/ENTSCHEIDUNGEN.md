# Offene Entscheidungen und Standardwerte

Dieses Dokument listet jede offene Frage aus den Entwürfen zu M3 bis M8, die an dich als Auftraggeber geht. Du hast gesagt, wir sollen die Standards nehmen und weitermachen. Deshalb wird jeweils der Standard gebaut, den die rechte Spalte nennt. Wenn du einen davon anders willst, sag es: Eine spätere Änderung kostet die Arbeit, die in der Zeile steht, plus Anpassung der Tests.

## M3: Sicht, Sinne und Schleichen

| Nr. | Frage | Standard, der jetzt gebaut wird |
|---|---|---|
| M3-1 | Welcher Meilenstein bringt Rauch- und Blendgranaten? | M6 mit der Polizei-Ausrüstung. `sight` bleibt ungenutzt. |
| M3-2 | Bekommt das Ducken (8.4) eine eigene Taste, und wann? | Nicht in M3. Schleichen läuft über die Geschwindigkeit. |
| M3-3 | Wie läuft das Team vor M6? | `party = 0` in Produktion. Team-Funktionen sind bis M6 nur in Tests aktiv. |
| M3-4 | Wie lange bleibt eine K.-o.-Figur sichtbar? | 2 s, danach verschwindet sie (Kapitel 7). |
| M3-5 | Schaden aus der Dunkelheit jenseits von 60 m erlauben? | Ja, mit eigenem Zähler und ohne Alarm. Entscheidung in M5. |
| M3-6 | Reichweite der Handschellen: M2.md nennt 2,5 m, Prompt 8.5 höchstens 2 m. | M3 lässt den M2-Wert stehen. Empfehlung: 2 m. |
| M3-7 | Was, wenn das Budget mit 80 Bots nicht hält? | Spielerzahl pro Shard auf 48 senken, mit Messbericht. |

## M4: Beute, Geld und Heat

| Nr. | Frage | Standard, der jetzt gebaut wird |
|---|---|---|
| M4-1 | Welche kleinen Delikte gehören zu M4? | Kiosk, Tankstelle, Geldautomat. Auto- und Taschendiebstahl in M5, Schmuggler in M6. |
| M4-2 | Wie läuft der Kleidungswechsel? | Überall, 4 s stehen, alle 2 Minuten. Wirkung bei der nächsten Prüfung. |
| M4-3 | Gibt es in M4 schon einen Laden? | Ja, nur Brecheisen (800 Cash) und Ladungen (150 Cash). |
| M4-4 | Geldwäsche (Kapitel 6) hat keine Wirkung und keinen Meilenstein. | Nicht in M4. Vorschlag: M6. |
| M4-5 | Entschädigung nach einem Absturz? | 500 Cash für alle der Runde, höchstens 3-mal in 24 Stunden (Schalter in `limits`). Ab dem vierten Absturz am Tag weicht das vom Wortlaut „alle dieselbe“ in Kapitel 3 ab. |
| M4-6 | Polizist mit Sichtkontakt, aber ohne Zuteilung: Prämie? | Keine Prämie. Er rückt nach, solange das Soll nicht erreicht ist. |
| M4-7 | Gehalt und „aktiv“? | 60 Cash pro aktiver Minute nach 4.10. Mit der Telemetrie auf ±15 % nachstellen. |
| M4-8 | AFK-Abfrage aus 8.5? | M6, weil erst mit dem Matchmaker ein Platz im Shard knapp wird. M4 nimmt nur Leerlaufzeit aus dem Gehalt. |
| M4-9 | Ticket-Laufzeit: Code hat 60 s, Kapitel 4 nennt 30 s. | M4 ändert nichts. Empfehlung: 30 s in M6. |
| M4-10 | Darf ein Räuber Beute freiwillig ablegen? | Ja (8.6 und 8.10a setzen es voraus). Aufheben nur durch das eigene Team, Polizei darf sicherstellen, Prämie nur für zugeteilte Einheiten. |
| M4-11 | Hubschrauber in M4? | Ja, als Quader mit einem Ton pro Sekunde. Modell und Dauergeräusch in M5. |
| M4-12 | Kopfgeld bei K. o.? | Wie entworfen: Ein K. o. zahlt (300 x Heat)/2. Die Tasche eines Polizisten nach K. o. zahlt 10 % statt 20 %. Kopfgeld 300 ist ein Startwert. |
| M4-13 | Handel zwischen Spielern (Kapitel 12 nennt keinen Meilenstein)? | Nicht in M4. Vorschlag: M7 zusammen mit dem Trust-Score. |
| M4-14 | Regel für heiße Ware, obwohl M4-Beute die Grenze nicht erreicht (höchstens etwa 10.800 Cash getragen)? | Regel wird fertig geliefert und akzeptiert. Inhalte über der Grenze kommen mit den Heists in M6. Tests senken den Grenzwert. |

## M5: Port Solano, Fahrzeuge und Tagesablauf

| Nr. | Frage | Standard, der jetzt gebaut wird |
|---|---|---|
| M5-1 | Welche Geräte sind Referenz-Laptop und Referenz-Handy? | Du nennst sie vor dem Messlauf. Bis dahin gelten die Profile `medium` und `low` und die Budgets aus Kapitel 10. |
| M5-2 | Tarnung in der Menge: NPCs sind an Takt und Sichtregel erkennbar. | Hinnehmen. M5 liefert den Messwert für Passanten bis 40 m mit Raycast und 30 Hz. Danach entscheidest du. |
| M5-3 | Schießen aus Fahrzeugen? | Nein. Kapitel 6 verlangt es nicht, und die erhöhte Kamera wäre ein Vorteil. |
| M5-4 | Fahrzeuge schon in M5 kaufen? | Ja, zwei Modelle (2.500 und 6.000 Cash), Dienstwagen kostenlos. |
| M5-5 | Tagesablauf? | Runde beginnt am Morgen, Nacht von Minute 25 bis 38. |
| M5-6 | Rammen? | Betäubt Figuren 2 s, 8 s Sperrfrist pro Opfer. Im Playtest nachstellen. |
| M5-7 | Dürfen Räuber fremde Fahrzeuge kurzschließen? | Ja, ohne Beutewert (Grund in 10.1). |
| M5-8 | Gibt es Schwimmen? | Nein. Wasser setzt die Figur zurück und macht das Fahrzeug zum Wrack. |
| M5-9 | Taschenlampe (8.2 nennt sie als Lichtquelle)? | Kein Gegenstand in M5. |
| M5-10 | Sperre und Nagelgurt ohne Rang bis M6? | Ja. Schalter `limits.ptools.minRank`. |
| M5-11 | Sollen NPC-Fahrzeuge einem Dienstwagen mit Sirene ausweichen? | Nein. Die Sirene ist nur Ton und Licht. |

## M6: Heists, Crews, Matchmaker und Ränge

| Nr. | Frage | Standard, der jetzt gebaut wird |
|---|---|---|
| M6-1 | Aufteilung der Heist-Beute? | Crew-Tresor, wenn alle Beteiligten zur selben Crew gehören. Sonst feste gierige Aufteilung nach Wert auf die Schließfächer der Beteiligten. |
| M6-2 | Ausbaustufen? | Tresor 100/200/400 Items (15.000 und 40.000 Cash). Werkstatt Garage und Reparatur (8.000, 20.000). Planungstisch Heist-Tafel und Konvoi-Hinweis 60 s vorher (10.000, 25.000). |
| M6-3 | Durchsuchung automatisch oder vor Ort? | Vor Ort durch Polizisten ab Rang Detective, Fenster von 3 Minuten nach der 90-s-Warnung. |
| M6-4 | Party aus Einsteiger und erfahrenem Konto? | Wörtlich nach 8.9 auf Einsteiger-Shards. Ein Veteran spielt dort mit. |
| M6-5 | Tutorial überspringbar? | Ja, mit Bestätigung. Der Einsteiger-Pool gilt trotzdem. |
| M6-6 | Ausrüstung auf privaten Shards? | Räuber Brecheisen mit 5 Ladungen, Polizei alle Freischaltungen, Garagen-Fahrzeuge. Es wird nichts gebucht. |
| M6-7 | Seiten-Bonus für die angenommene andere Seite? | 25 Cash pro aktiver Minute, höchstens 40 Minuten. Mit der Telemetrie nachstellen. |
| M6-8 | Tick-Anteil für die M6-Systeme? | 0,2 ms aus „Eingaben und Bewegung“ (4,0 auf 3,8 ms), wenn `docs/M5.md` für `movement` p99 ≤ 3,8 ms zeigt. Sonst gilt das Abbruchkriterium aus Kapitel 10 (weniger Spieler). |
| M6-9 | Geldwäsche, Schmuggler-Lieferungen, Händler-NPCs und Rauch haben keinen Meilenstein. | Nicht in M6. Vorschlag: eigener Meilenstein nach M7. |
| M6-10 | Crew-Mitglieder in verschiedenen Partys? | Kommen nie auf denselben Shard (Team = Party, höchstens 4 einer Crew pro Runde). |
| M6-11 | Mindestzahl für den Start eines neuen Shards? | 16 Spieler mit Räuber-Anteil im Band (11 zu 5). |
| M6-12 | Rangschwellen der Polizei? | 500/2.000/6.000 Rangpunkte. Streife: Pistole, Taser, Nagelgurt. Detective: zusätzlich Straßensperre, Durchsuchung, Schrotflinte. SWAT: zusätzlich Gewehr. Einsatzleitung: zusätzlich Hubschrauber lenken. |

## M7: Anti-Cheat, Moderation und Sanktionen

| Nr. | Frage | Standard, der jetzt gebaut wird |
|---|---|---|
| M7-1 | Tick-Anteil für Anti-Cheat? | 0,35 ms aus „Snapshots kodieren“ (4,0 auf 3,65 ms), wenn `docs/M6.md` für `net` p99 ≤ 3,65 ms zeigt. Sonst gilt das Abbruchkriterium aus Kapitel 10. |
| M7-2 | Handel in M7, obwohl Kapitel 12 ihn nicht nennt (M4 und M6 haben ihn an M7 gegeben)? | Ja, nur Crew und Lobby. |
| M7-3 | Handelsgrenzen in Stufe `limited`? | 3 Handel und 10.000 Cash pro Tag. |
| M7-4 | Ban und Unban im Staff-Bot? | Ja, mit TOTP-Code als Befehlsoption. |
| M7-5 | Obergrenze der Erstattung an Opfer? | 50.000 Cash pro Konto und Season. |
| M7-6 | Ban-Wellen? | In zufälligen Abständen von 72 bis 168 Stunden. |
| M7-7 | Meldungen mit Freitext? | Nein, nur Kategorie, zwei Klicks. |
| M7-8 | Aufbewahrung abgelaufener Sanktionen? | 1 Jahr, damit „bei Wiederholung“ (8.12) erkennbar bleibt. Der Anwalt bestätigt. |
| M7-9 | ML-Modell (Stufe 3)? | Erst ab 200 bestätigten Fällen und nur für die Reihenfolge der Prüfung. |
| M7-10 | Discord-Signale? | `DISCORD_ACCOUNT_AGE_SIGNAL` an bis zur Prüfung der Developer Policy, `DISCORD_MFA_SIGNAL` aus. |
| M7-11 | Rechte der Moderatoren? | Sperren bis 7 Tage. Bans und Aufhebungen nur Leads. |
| M7-12 | Antwortfrist für Einsprüche? | 14 Tage. |

## M8: Beta, Seasons, Shop und Betrieb

| Nr. | Frage | Standard, der jetzt gebaut wird |
|---|---|---|
| M8-1 | Erwartete Spitzenlast `P` für den Lasttest? | 1.000 gleichzeitige Spieler in der offenen Beta, Test mit 3.000. Vor Discovery neu festlegen. |
| M8-2 | Zeitpunkt des Season-Wechsels? | Alle 14 Tage montags 06:00 Uhr deutscher Zeit, Schlussfenster ab 05:20 Uhr. |
| M8-3 | Grundbelohnung pro Season? | Ein Titel „Season N“ und ein Avatar-Rahmen. |
| M8-4 | Schwelle der ersten Season ohne Messwerte? | 300 Ruf je Seite, danach `rewardThreshold`. |
| M8-5 | Was überlebt den Wipe? | Crews überleben. Nur Ausbaustufen und Tresor werden zurückgesetzt. |
| M8-6 | Abnahme der FP-Quote? | Zwei Wochen in Folge unter 0,1 % als Punktwert, die obere Grenze wird nur berichtet. Hinweis „nicht belastbar“ unter 3.000 aktiven Konten. |
| M8-7 | Wann geht der Shop an? | Erst nach Monetization-Checkliste und juristischer Prüfung (`SHOP_ENABLED` aus). |
| M8-8 | Bestenliste? | Gebannte und Konten mit offenem Flag fehlen. Streamer erscheinen anonym. |
| M8-9 | Tick-Anteil für das System `style`? | 0,02 ms aus „Eingaben und Bewegung“ (3,8 auf 3,78 ms), wenn `docs/M6.md` für `movement` p99 ≤ 3,78 ms zeigt. Sonst gilt das Abbruchkriterium aus Kapitel 10. |
| M8-10 | Statusseite? | Bei einem zweiten Anbieter. Posts in einen Kanal `#status` des Community-Discords. |
| M8-11 | Geschlossene Beta: ab wie vielen Spielern startet ein neuer Shard? | Ab 8 statt 16. |
| M8-12 | Bereitschaft? | `critical` mit Erwähnung einer Rolle im Staff-Kanal, keine Telefon-Alarmierung. |
| M8-13 | Hosting-Anbieter mit Pauschal-Traffic in der EU? | Du wählst nach `docs/kosten.md`. Die Manifeste sind anbieterneutral. |
| M8-14 | Kosmetik-Inhalte, Emote-Animationen und Titel-Namen? | Platzhalter aus 3.1. `ageReviewed` setzt du nach der Prüfung. |

## Was nur du prüfen kannst

Dafür gibt es hier keine Spieler, Geräte, Infrastruktur oder Rechtsberatung. Im Code stehen die Platzhalter als `TODO(HR)`, jeweils mit Eintrag in `docs/OFFEN.md`.

### Echtes Discord, Geräte und Spieler

| Meilenstein | Was | Platzhalter bis dahin |
|---|---|---|
| M3, M4, M5, M6, M7, M8 | Echtes Discord: Proxy und Gateway, Sitzungs-Token, Lobby, Instanz-API, Rich Presence, SDK auf iOS und Android, WebGL2 im WebView, Browser-Signale unter Discords CSP, Staff-Bot, echte Käufe, Webhooks | Nachgebautes Discord und SDK wie in M1 (M6 und M8 mit Instanz- und Entitlement-API, Schein-Interaktionen für den Staff-Bot). Tests in Chromium, Firefox und WebKit ohne Discord. Kaufen im Testmodus der Entwicklungs-App |
| M3, M4, M5, M6 | Bedienung mit Maus, Touch und Gamepad auf echten Geräten, Spielgefühl, Fahrgefühl, Schwierigkeit der Mini-Spiele | Rauchtest mit Touch-Emulation im Browser. Startwerte aus 10.3. Du spielst Loop, Kronenturm Solo und Tutorial selbst |
| M5 | 60 FPS auf dem Referenz-Laptop, 30 FPS und Hitze auf dem Referenz-Handy, Texturspeicher und Heap | Messlauf mit Ergebnisbild, `bots:drive`, Zählwerte aus der CI. Du misst und trägst das Ergebnis in `docs/M5.md` ein. iOS und Android bleiben im Developer Portal aus, bis die Messung besteht |
| M7 | Rohdaten echter Mäuse, Touch-Geräte und Gamepads, Trennschärfe von `classifyDevice` | Synthetische Profile aus `HumanAim`. Zielhilfe bleibt 0, bis die Klasse sicher ist |
| M3, M4, M5, M6, M7, M8 | Verhalten und Balance echter Spieler: Peilen über Voice, Absprachen, Ghosting, Farm-Routen, Griefing, Verdienst beider Seiten ±15 %, Seiten-Verhältnis, False Positives (unter 0,1 % pro Woche), Review-Kapazität (unter 3 min pro Fall, Median unter 48 h) | Red-Team-Bots, Startwerte aus 10.3, Zeilen `loot_run`, `econ`, `ram`, `street`, `roadblock` für die Beta. Simulation mit 1.000 Bot-Partys. `HumanAim`-Modell. Kennzahlen im Dashboard. Messung in der Beta (M8) |
| M7 | Erkennungsrate gegen gekaufte Cheats | Red-Team-Clients aus 8.2, Bug-Bounty durch dich |
| M3, M4, M5, M6, M8 | Modelle, Animationen und Ton (Figuren, Fahrzeuge, Stadt, Tresor, Wachleute, Outfits, Emotes und weitere) | Quader und einfache Formen mit Farben, Oszillator-Töne. `docs/ASSET_LICENSES.md` |
| M5 | Budgets mit echten Assets | CI-Prüfung läuft mit Platzhaltern und greift, sobald Assets dazukommen |
| M6 | Wortfilter und Sperrliste für Namen in Deutsch und Englisch | Kleine Startliste im Repo, Pflege durch dich |
| M7 | Zwei-Faktor-Einrichtung echter Staff-Mitglieder | Test mit festem TOTP-Geheimnis |

### Infrastruktur und Messwerte

| Meilenstein | Was | Platzhalter bis dahin |
|---|---|---|
| M3, M5, M8 | Tick-Budget auf Produktions-Hardware (ein Kern plus ein Worker-Kern), Ladezeit über Proxy und CDN | Messwerte mit CPU-Typ in `docs/M3.md` und `docs/M5.md`. Gedrosselter Lauf auf der Build-Maschine. Wiederholung in M8 |
| M3 | `SharedArrayBuffer` und Worker im Ziel-Container | Start-Prüfung: Ohne Worker startet der Server in Produktion nicht |
| M3 | Pop-in bei echten Verbindungen | Loopback mit 0, 100, 200, 400 ms. Zähler `late_reveal` pro Zelle für die Beta |
| M3, M4, M5 | Dichtester Bezirk und echte Punkte von Port Solano, Wege zwischen Delikt und Punkt, Wachleute und Heists auf der echten Map (die Map kommt in M5, Heists in M6) | Blockviertel, Kioskviertel mit 6 Platzhalter-Punkten, geschlossene Gebäudehüllen. Messung in M5 wiederholen |
| M4, M7 | PostgreSQL im Betrieb (Ausfall, Failover, Replikation, Sicherung), ClickHouse, Objektspeicher, Kosten pro Shard-Stunde | Lokales PostgreSQL 16 mit Messwert der Commit-Zeit, Runbook-Eintrag. JSON-Zeilen der `TelemetrySink`. MinIO und ClickHouse als CI-Dienste, `FsObjectStore`, Rechnung in `docs/kosten.md` |
| M4, M6, M8 | Agones-Neustart, Flotte, Kubernetes, Envoy, Redis-Cluster, NetworkPolicy, Sicherungen | Kindprozess im Test, `LocalFleet`, `tools/devgateway`, lokales Redis. Manifeste mit Strukturtests, `kubeconform` und `promtool` in der CI |
| M8 | Lasttest mit `3 × P` auf Staging, Discord-Grenzen bei echten Anmeldungen | `pnpm loadtest:local` mit 2 Shards und festen Kernen, `tools/loadtest` mit K8s-Job, Bericht als Vorlage |
| M8 | Prometheus, Alertmanager, Grafana mit echten Zielen, Alarm-Zustellung, Statusseite auf eigenem Host, Webhook in den Community-Discord | Regel-Tests gegen den Metrik-Export, Dashboards als JSON, `apps/status` lokal mit Schein-Webhook |
| M8 | Kosten pro Spielerstunde in Produktion | Rechnung aus Messwerten in `docs/kosten.md` |
| M8 | Webhook-Zustellung und Verhalten bei Erstattung (`UPDATE` oder `DELETE`) | Beide Fälle im Test, täglicher Abgleich als Netz |
| M8 | Anlegen der SKUs im Portal (Typ Durable, nie löschbar), App-Verifizierung, Discovery, App-Tester, Grenze von 25 Mitgliedern | `BETA_STAGE`, `beta_allowlist`, Checkliste `docs/BETA.md` |

### Verschoben auf spätere Meilensteine

| Meilenstein | Was | Platzhalter bis dahin |
|---|---|---|
| M3 | Wetter, Nacht, Fahrzeuge, NPCs im Interest-System (kommen in M5) | Fester Zustand `env`, `kind` 2 und 3 reserviert |
| M4 | ClickHouse für `econ`-Zeilen, Anomalie-Erkennung, Paar-Statistik (kommen in M7) | JSON-Zeilen der `TelemetrySink` |
| M4 | NPC-Zeugen, Fahrzeuge an Extraction-Punkten, Straßensperren (kommen in M5) | `heat.raise` kennt die Ursachen, `footOnly` wird erst mit Fahrzeugen wirksam |
| M6 | Gerätetyp aus Rohdaten für die Touch-Vorliebe, Verknüpfung zu Gebannten, offene Flags (kommen in M7) | `Hello.device`, `account_flags` leer |

### Recht und Organisation

| Meilenstein | Was | Platzhalter bis dahin |
|---|---|---|
| M7, M8 | Datenschutzerklärung, Nutzungsbedingungen, Impressum, Datenschutz-Folgenabschätzung, Interessenabwägung, Verarbeitungsverzeichnis, AV-Verträge, Widerruf im Shop, Fristen und Schalter-Freigaben (Aufgabe von dir und dem Anwalt) | Seiten `/legal/*` mit Platzhaltertext bis zur Freigabe. `docs/DATEN.md` als Vorlage, Entwürfe in `docs/legal/` |
| M8 | Beratung bei USK oder FSM, Prüfung von Kosmetik und Emotes | `jugendschutz-dossier.md`, `ageReviewed` |
