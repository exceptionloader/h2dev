# FlashFishing

Angel-Plugin für Flash. Statt Vanilla-Beute gibt es 22 eigene Fische in fünf Seltenheiten, jeder mit eigener Größe, dazu ein Fischbuch, Angel-Level, Verkauf über Vault und feste Angelwettbewerbe.

Läuft auf Folia (getestet auf 26.1.2 und 26.3) und Paper ab 26.1.2.

## Was drin ist

- **22 Fische** von der Grundel bis zum Blitzhecht. Viele beißen nur in bestimmten Biomen, nachts, bei Regen oder Gewitter. Der Blitzhecht zum Beispiel nur, wenn es draußen richtig kracht.
- **Größen** werden pro Fang ausgewürfelt. Kleine Exemplare sind normal, richtig große selten (bei einem Hecht von 50 bis 130 cm landen nur rund 6 % über 122 cm).
- **Fischbuch** (`/angeln`): eine Reihe pro Seltenheit. Gefangene Arten zeigen Anzahl, größten Fang, Serverrekord und wo man sie findet. Unbekannte Arten verraten nur Seltenheit und einen Hinweis.
- **Angel-Level** bis 50. Jeder Fang gibt XP (große Fische mehr), höhere Level machen seltene Fische etwas wahrscheinlicher. Legendär bleibt aber auch auf Level 50 bei gut einem Prozent.
- **Köder** in der anderen Hand (also Items, nicht die Verzauberung): Spinnenaugen und Co. erhöhen die Chance auf Seltenes, manche Fische haben einen Lieblingsköder (Brot für Karpfen, Gammelfleisch für den Wels). Glück des Meeres hilft auch ein bisschen. Verbraucht wird ein Köder nur, wenn er etwas gebracht hat, Brot als Proviant in der Zweithand bleibt also liegen.
- **Funde**: Ab und zu hängt etwas anderes am Haken, z.B. eine Flaschenpost mit Zetteln von anderen Anglern, Nautilusschalen oder sehr selten ein Herz des Meeres. Plus normaler Müll.
- **Verkaufen** über ein Menü, Preis nach Seltenheit und Größe. Wahlweise alles oder alles außer epischen und legendären Fischen. Einzelne Trophäen gehen nur per Shift-Klick weg, damit niemand aus Versehen seinen Legendären verkauft.
- **Angelwettbewerb** zu festen Zeiten (Standard: Mittwoch 19 Uhr und Samstag 20 Uhr, je 30 Minuten). Entweder nach Punkten oder "größter Fisch einer bestimmten Art". Bossbar mit Restzeit und Platz, Geld und/oder Befehle als Preise für die Plätze 1 bis 3. Ausgezahlt wird erst, wenn das Ergebnis in der Datenbank steht, damit niemand doppelt Geld bekommt.
- Texte auf Deutsch und Englisch, je nach Client-Sprache.

## Einrichtung

Voraussetzungen:

- Java 25
- Folia oder Paper 26.1.2+
- MariaDB oder MySQL
- Vault und ein Economy-Plugin (auf Folia am besten [VaultUnlocked](https://modrinth.com/plugin/vaultunlocked)). Ohne Vault läuft alles außer dem Verkaufen.

1. `FlashFishing-1.0.0.jar` in den `plugins`-Ordner legen und den Server einmal starten. Das Plugin legt `config.yml`, `fish.yml` und `lang/` an und schaltet sich ohne Datenbank wieder ab.
2. In der `config.yml` unter `database` die Zugangsdaten eintragen. Die Tabellen (`ff_players`, `ff_fishbook`, `ff_catches`, `ff_contests`, `ff_contest_entries`) werden automatisch angelegt.
3. Server neu starten.

Bei MySQL 8 ohne SSL braucht es meistens noch `allowPublicKeyRetrieval: 'true'` unter `database.properties`.

Alles andere (Seltenheiten, Preise, XP-Kurve, Anti-AFK-Werte, Wettbewerbstermine, Preise) steht kommentiert in der `config.yml`. Fische ändert man in der `fish.yml`, Texte in `lang/de.yml` und `lang/en.yml`. Nach Änderungen reicht `/angeln admin reload`, nur für die Datenbank braucht es einen Neustart. Hat eine Datei einen Fehler (auch einen YAML-Syntaxfehler), bleibt die alte Version aktiv und in der Antwort steht, was kaputt ist.

## Befehle

| Befehl | Was passiert | Recht |
|---|---|---|
| `/angeln` (auch `/fischbuch`, `/fishing`) | Fischbuch öffnen | `flashfishing.use` |
| `/angeln verkaufen` (`sell`) | Verkaufsmenü | `flashfishing.sell` |
| `/angeln top` | Die 10 besten Angler | `flashfishing.use` |
| `/angeln wettbewerb` (`contest`) | Laufender Wettbewerb oder nächster Termin | `flashfishing.use` |
| `/angeln admin reload` | Config, Fische und Texte neu laden | `flashfishing.admin` |
| `/angeln admin wettbewerb start [minuten] [points\|species]` | Wettbewerb sofort starten | `flashfishing.admin` |
| `/angeln admin wettbewerb stop` | Wettbewerb beenden und auswerten | `flashfishing.admin` |
| `/angeln admin give <spieler> <fisch> [cm]` | Fisch vergeben (z.B. für Events) | `flashfishing.admin` |

## Rechte

| Recht | Standard |
|---|---|
| `flashfishing.use` | alle |
| `flashfishing.sell` | alle |
| `flashfishing.admin` | OP (enthält die beiden anderen) |

## Wie es unter der Haube läuft

**Folia:** Alles läuft über die Folia-Scheduler. Fänge werden auf dem Region-Thread des Spielers verarbeitet, der Wettbewerb tickt auf dem globalen Region-Thread, Bossbars und Menüs werden immer auf dem Thread des jeweiligen Spielers angefasst. Die Datenbank hat einen eigenen Thread und wird nie von einem Spieler- oder Region-Thread aus benutzt. Weil dieser Thread alles der Reihe nach abarbeitet, ist ein Fang immer gespeichert, bevor jemand versuchen kann, ihn zu verkaufen. Profile werden schon im `AsyncPlayerPreLoginEvent` geladen.

**Keine doppelten Fische:** Jeder Fisch bekommt beim Fang eine eigene ID und landet in `ff_catches`. Beim Verkauf markiert die Datenbank ihn als verkauft. Ein kopierter Fisch (egal über welchen Bug) bringt also kein zweites Mal Geld, er wird beim Verkaufsversuch entfernt und in der Konsole gemeldet. Das Verkaufsmenü ist nur eine Ansicht des eigenen Inventars, man legt dort nichts hinein, und jeder Klick in den Menüs wird abgebrochen.

**AFK-Farmen lohnen sich nicht:**
- Kleine Becken zählen nicht. Wie bei Vanilla braucht es offenes Wasser (5x5, zwei Blöcke tief, darüber frei), sonst gibt es nur Müll.
- Jeder Chunk hat einen Fischbestand, der bei jedem Fang sinkt und sich langsam erholt. Wer an einer Stelle bleibt, fischt sie mit der Zeit leer (bei zwei bis drei Fängen pro Minute nach etwa 15 bis 25 Minuten, mit der Köder-Verzauberung schneller). Eine Farm ist damit nach kurzer Zeit leer.
- Wer über sechs Fänge hinweg exakt gleich steht und schaut (kein Pixel Mausbewegung), bekommt danach nur noch Müll. Ein normaler Spieler merkt davon nichts, ein Autoclicker schon.

Farm-Fänge bringen also nur Müll: keine Angel-XP, keine Vanilla-Erfahrungskugeln, keine Wettbewerbspunkte, keine Rekorde. Der Spieler bekommt jeweils eine kurze Nachricht, warum.

## Bauen

```
mvn package
```

Die fertige Jar liegt dann in `target/`. `mvn test` lässt die Tests laufen (Würfeln, Größen, Preise, Level-Kurve, Wettbewerbstermine, Fischbestand). Mit einer Test-Datenbank laufen zusätzlich Tests für Verkauf, Dupe-Schutz, Speichern und Wettbewerbsabschluss:

```
FF_TEST_DB="localhost;3306;flash_test;benutzer;passwort" mvn test
```

Die Tests legen ihre eigenen Tabellen mit dem Präfix `fft_` an.
