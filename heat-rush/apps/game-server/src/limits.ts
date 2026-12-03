/**
 * Serverseitige Grenzwerte für Anti-Cheat und Missbrauchsschutz.
 * Diese Datei liegt bewusst nur im Server. Sie darf nie in ein Paket wandern, das der Client lädt.
 */
import {
  OTHER_ACTIONS_PER_SECOND,
  TAKE_ACTIONS_PER_SECOND,
  VEHICLE_ACTIONS_PER_SECOND,
} from '@heatrush/protocol';
import { STREET_ACT, VEHICLE_ACT } from '@heatrush/sim';

/**
 * Grenzwerte des Fog-of-War (docs/design/M3.md 4.2 bis 4.5, Startwerte aus 10.3). Sie werden in
 * M3 gemessen und dann nachgestellt. Der Schutz wird dabei nie gelockert: Reicht das Budget
 * nicht, sinkt die Spielerzahl pro Shard.
 */
export interface FogLimits {
  /** Bis hierhin (Meter) werden alle Blickpunkte geprüft, und so weit reicht die Rückfallregel. */
  nearRange: number;
  /** Bis hierhin (Meter) kommt eine Entität in Stufe 0 (30 Hz), darüber in Stufe 1 (15 Hz). */
  tier0Range: number;
  /** Umkreis (Meter), in dem eine Figur ohne gültige Position an alle übertragen wird. */
  invalidRange: number;
  /** Umkreis (Meter), in dem alle Figuren übertragen werden, solange der Worker ausgefallen ist. */
  workerDownRange: number;
  /** Höchstens so viele Strahlen und Sphere-Casts pro Durchlauf (60.000 pro Sekunde). */
  raysPerPass: number;
  /** Nach so vielen Millisekunden bricht ein Durchlauf ab. */
  passAbortMs: number;
  /** So viele Strahlen bekommt jeder Betrachter eines Durchlaufs sicher. */
  raysGuaranteed: number;
  /** Ein Durchlauf rechnet die Betrachter mit slot % viewerPhases === tick % viewerPhases. */
  viewerPhases: number;
  /** Nachlauf: So viele Ticks bleibt eine Figur übertragen, nachdem sie zuletzt sichtbar war. */
  lingerTicks: number;
  /** Ein ungeprüftes Paar oder eine alte Zeile gilt höchstens so lange, dann greift die Rückfallregel. */
  staleTicks: number;
  /** Liefert der Worker so viele Ticks keine Zeile, gilt er als ausgefallen. */
  workerDownTicks: number;
  /** Vorhalt: feste Anteile in Millisekunden (zwei Ticks Eingabe, Interpolation, ein Tick). */
  leadBaseMs: number;
  /** Vorhalt: Unter- und Obergrenze in Millisekunden. Die Obergrenze gilt auch bei höherem Ping. */
  leadMinMs: number;
  leadMaxMs: number;
  /** Tempo (m/s), mit dem aus der Vorhalte-Zeit eine Strecke wird. */
  leadSpeed: number;
  /** Verbreiterung des Ziels: Schulterbreite (Meter) und Zeit (Millisekunden) bei leadSpeed. */
  widenShoulder: number;
  widenMs: number;
  /**
   * Ein Handle verfällt so viele Ticks nach dem Ende des Sichtkontakts: gezählt ab dem letzten
   * Tick mit eigenem Grund der Übertragung, der Nachlauf zählt nicht mit (Prompt 8.2).
   */
  handleTtlTicks: number;
  /** Ein neues Handle war bei diesem Betrachter so viele Ticks lang nicht vergeben. */
  handleReuseTicks: number;
  /** Nach Treffer, Taser oder Handschellen bleibt der Angreifer so lange erzwungen übertragen. */
  forceTicks: number;
  /** So lange nach einem Schuss ist eine Figur nachts so weit zu sehen wie am Tag. */
  muzzleFlashTicks: number;
  /** Eine Figur ohne gültige Position wird nach so vielen Ticks zurückgesetzt. */
  invalidResetTicks: number;
  /** Wächter: Der Angreifer muss dem Opfer in so vielen Ticks vor dem Schaden übertragen worden sein. */
  auditTicks: number;
  /** So lange nach dem Umfallen bleibt eine K.-o.-Figur sichtbar (2 Sekunden). */
  deadVisibleTicks: number;
  /** Zeitbudget eines Durchlaufs im Worker (p99, Millisekunden), nur für Messung und Alarm. */
  passBudgetMs: number;
  /** Team-Marker und Objekte kommen alle so viele Ticks. */
  slowIntervalTicks: number;
}

/** Grenzwerte der Interaktionen, die nur der Server kennt (docs/design/M3.md 4.6 bis 4.8). */
export interface InteractLimits {
  /**
   * Ein Handle, das dem Client in so vielen Ticks nie übertragen wurde, ist der Verstoß
   * target_unknown. Für Türen und Container gilt keine Frist: Der Client behält ihre Datensätze,
   * geraten ist dort nur eine ID, die er nie bekam.
   */
  unknownTargetTicks: number;
  /** Kein Versteck in so vielen Ticks nach eigener Wirkung (Schuss, Taser, Handschellen). */
  effectHideTicks: number;
  /** Höchstens so viele Einträge würfelt der Server in einen Container. */
  maxContainerItems: number;
}

/** Grenzwerte der Geräusche (docs/design/M3.md 4.9). Hörweiten in Metern. */
export interface SoundLimits {
  rangeSprint: number;
  rangeWalk: number;
  rangeShot: number;
  rangeTaser: number;
  rangeDoor: number;
  rangeHide: number;
  /** Schritt-Takt in Ticks beim Sprinten und beim Gehen. */
  stepTicksSprint: number;
  stepTicksWalk: number;
  /** So lange bleiben Winkel- und Entfernungs-Abweichung pro Paar aus Hörer und Quelle fest. */
  offsetTicks: number;
  /** Größte Abweichung der Richtung in Protokoll-Einheiten (±11,25°). */
  angleOffsetMax: number;
  /** Faktor auf die Entfernung: 1 ± rangeFactorSpread. */
  rangeFactorSpread: number;
  /** Unter nearRange gilt ein Geräusch als nah, unter midRange als mittel, sonst als fern. */
  nearRange: number;
  midRange: number;
  /** Höchstens so viele Geräusche pro Hörer und Tick, nahe zuerst. */
  maxPerTick: number;
  /** Hörweite des Alarms eines Delikt-Ziels in Metern (seit M4, docs/design/M4.md 4.6). */
  alarmRange: number;
  /**
   * Hörweite des Hubschraubers in Metern (seit M4, ENTSCHEIDUNGEN M4-11). Er fliegt 80 m hoch:
   * Die Weite gilt im Raum, nicht am Boden.
   */
  helicopterRange: number;
}

export interface Limits {
  /** Ticks, die eine neue Verbindung Zeit hat, ein gültiges Hello zu senden. */
  helloTimeoutTicks: number;
  /** Ticks ohne Eingabe-Frame, nach denen ein Spieler getrennt wird. */
  inputTimeoutTicks: number;
  /**
   * Maximale Zahl gleichzeitig wartender, noch nicht angemeldeter Verbindungen. Ist sie
   * erreicht, verdrängt eine neue Verbindung die, die am längsten wartet. Mit 0 nimmt der
   * Shard keine neuen Verbindungen an.
   */
  maxPendingConnections: number;

  /**
   * Wie weit in der Zukunft eine Eingabe liegen darf (in Ticks). Jede Eingabe nennt den
   * Server-Tick, für den sie gilt, und wird genau in diesem Tick simuliert. Eingaben für bereits
   * simulierte Ticks kommen zu spät und verfallen. Eingaben, die weiter als dieser Wert in der
   * Zukunft liegen, verfallen ebenfalls und zählen als Verstoß. Damit kann kein Client schneller
   * laufen als die Server-Uhr, und aufgestaute Eingaben im Schub zu senden bringt nichts.
   */
  maxFutureTicks: number;
  /**
   * Schonfrist in Ticks: So lange zählen zu frühe Eingaben nicht als Verstoß, nachdem der
   * Server einem Client selbst einen Rückstand gemeldet hat (Vorlauf 0 oder negativ) oder selbst
   * im Rückstand war. In beiden Fällen stellt ein ehrlicher Client seine Tick-Uhr vor, während
   * ältere Eingaben noch unterwegs sind, und landet kurz zu weit vorn. Dieselbe Frist gilt
   * direkt nach der Anmeldung: Bis zur ersten Rückmeldung ist die Tick-Uhr des Clients nur
   * geschätzt. Die Eingaben verfallen trotzdem: Die Schonfrist bringt keine Bewegung, nur keine
   * Punkte.
   */
  earlyGraceTicks: number;
  /**
   * Ab so vielen fälligen, noch nicht simulierten Ticks gilt der Server selbst als im Rückstand
   * (Garbage Collection, überlasteter Host). Ein einzelner fälliger Tick ist Alltag.
   */
  serverLateTicks: number;
  /**
   * Höchstens so viele fällige Ticks rechnet der Shard an, wenn er prüft, ob eine Eingabe zu
   * früh kommt. Begrenzt zusammen mit maxFutureTicks, wie viele Eingaben pro Spieler warten.
   */
  maxBacklogTicks: number;

  /**
   * Zeitbudget für Eingabe-Frames (Token-Bucket). Pro Tick kommt etwas mehr als ein Frame dazu
   * (Toleranz für leicht abweichende Uhren). Die Kapazität entspricht der Eingabe-Frist: Ein
   * ehrlicher Client darf nach einem Netzwerkhänger alle aufgestauten Frames auf einmal
   * schicken, ohne aufzufallen. Wer dauerhaft mehr Frames schickt, als Zeit vergangen ist
   * (Flooding), leert das Budget und sammelt Verstöße.
   */
  inputBucketCapacity: number;
  inputBucketRefillPerTick: number;
  /**
   * Eigenes, kleines Zeitbudget für Aktionen (zusätzlich zum Budget für alle Nachrichten): Eine
   * Aktion beschäftigt ein System, deshalb dürfen es nur wenige pro Sekunde sein. Was darüber
   * liegt, wird ohne Antwort verworfen und zählt als Verstoß "rate_limit".
   */
  actionBucketCapacity: number;
  actionBucketRefillPerTick: number;
  /**
   * So lange bleibt eine Figur nach einem Verbindungsabbruch in der Welt (steht still, ist
   * angreifbar), damit niemand per Disconnect flieht. Meldet sich das Konto in dieser Zeit
   * wieder an, übernimmt die neue Verbindung die Figur. Gilt nicht für Rauswürfe wegen Verstoß.
   */
  reconnectHoldTicks: number;

  /**
   * Ticks ohne Fortschritt bei den Bestätigungen, nach denen keine neuen Snapshots mehr
   * gesendet werden, solange noch einer unbestätigt ist.
   * Der Sendepuffer zeigt nur den Stau bis zum nächsten Proxy, nicht bis zum Spieler. Maßgeblich
   * sind deshalb die Bestätigungen: Bleiben sie aus, pausiert der Server, statt Daten in eine
   * hängende Verbindung zu schieben. Gezählt wird der Fortschritt, nicht das Alter des
   * bestätigten Snapshots: Eine langsame, aber gleichmäßige Verbindung (Umlaufzeit über
   * 500 ms) bestätigt ständig und bekommt weiter jeden Snapshot.
   */
  ackPauseTicks: number;
  /**
   * Unbestätigte Snapshot-Ticks, ab denen der Server pausiert, auch wenn weiter Bestätigungen
   * eintreffen. Fängt eine Leitung ab, die langsamer abfließt, als der Server sendet: Dort
   * schreiten die Bestätigungen voran, aber der Stau und das Alter der Snapshots wachsen ohne
   * Ende. 45 Ticks (1,5 s) lassen Umlaufzeiten bis über 1 Sekunde ungebremst.
   */
  ackMaxLagTicks: number;
  /** Ticks ohne Fortschritt bei den Bestätigungen, nach denen getrennt wird. */
  ackKickTicks: number;

  /** Ab diesem Punktestand wird die Verbindung wegen Regelverstößen getrennt. */
  violationKickScore: number;
  /** Abbau des Punktestands pro Tick. */
  violationDecayPerTick: number;
  violationWeights: {
    rateLimit: number;
    /** Pro Eingabe, die zu weit in der Zukunft liegt. */
    inputEarly: number;
    seqReplay: number;
    ackInvalid: number;
    /** Ziel einer Interaktion, das diesem Client nie übertragen wurde (geratene ID). */
    targetUnknown: number;
  };

  /** Ab so vielen Bytes im Sendepuffer werden Snapshots für diesen Client ausgelassen. */
  maxSendBufferBytes: number;

  /** So oft (in Ticks) holt der Server die Zähler des Shards ab und gibt sie an die Telemetrie. */
  statsIntervalTicks: number;

  fog: FogLimits;
  interact: InteractLimits;
  sound: SoundLimits;
  // Seit M4
  round: RoundLimits;
  ledger: LedgerLimits;
  heat: HeatLimits;
  dispatch: DispatchLimits;
  crime: CrimeLimits;
  loot: LootLimits;
  extract: ExtractLimits;
  bounty: BountyLimits;
  actionRates: ActionRateLimits;
  // Seit M5 (docs/design/M5.md 4, Startwerte aus 10.3)
  vehicle: VehicleLimits;
  collision: CollisionLimits;
  traffic: TrafficLimits;
  ped: PedLimits;
  street: StreetLimits;
  ptools: PtoolsLimits;
  env: EnvLimits;
}

/** Gruppen der Grenzwerte, die einzeln und teilweise überschrieben werden. */
type LimitGroup =
  | 'violationWeights'
  | 'fog'
  | 'interact'
  | 'sound'
  | 'round'
  | 'ledger'
  | 'heat'
  | 'dispatch'
  | 'crime'
  | 'loot'
  | 'extract'
  | 'bounty'
  | 'actionRates'
  | 'vehicle'
  | 'collision'
  | 'traffic'
  | 'ped'
  | 'street'
  | 'ptools'
  | 'env';

/** Runde und Beitritt (docs/design/M4.md 4.1 und 4.2). Den Ablauf in Ticks nennt ROUND in packages/sim. */
export interface RoundLimits {
  /** Höchstens so viele aktive Figuren hält die Teilnehmerliste (dazu alle Ausgeschiedenen). */
  maxActive: number;
  /** Die Punktetafel in Round wird höchstens so oft erneuert. */
  scoreboardTicks: number;
  /** Steht enter länger aus, endet der Beitritt mit Kick ServerError. */
  enterTimeoutTicks: number;
  /** Nach Ende der Runde und Commit von closeRound folgt nach so vielen Ticks Kick RoundOver. */
  endKickTicks: number;
  /** Kommt der Commit von closeRound so lange nicht, endet der Prozess mit Code 1. */
  closeTimeoutMs: number;
  /** So oft geht außerhalb des Ticks ein Lebenszeichen an die Datenbank. */
  heartbeatMs: number;
}

/** Ledger-Warteschlange (docs/design/M4.md 4.1, Startwerte aus 10.3). */
export interface LedgerLimits {
  /** Verbindungen zum LedgerClient. */
  connections: number;
  /** Rückstau ab so vielen offenen Buchungen. */
  maxOpen: number;
  /** Rückstau, wenn die älteste Buchung so viele Ticks wartet. */
  staleTicks: number;
  /** Zeitüberschreitung einer Buchung. Danach wird sie mit demselben Schlüssel wiederholt. */
  timeoutMs: number;
  /** Wiederholung nach 100, 200, 400 bis höchstens retryMaxMs. */
  retryBaseMs: number;
  retryMaxMs: number;
  /** Höchstens so viele neue Buchungen pro pumpLedger. */
  maxNewPerPump: number;
  /** Alarm, wenn eine Buchung länger aussteht. */
  alarmMs: number;
}

/** Heat und Kameras (docs/design/M4.md 4.3 und 4.4). */
export interface HeatLimits {
  /** Prüfung zum Absinken alle checkTicks ± checkJitterTicks. */
  checkTicks: number;
  checkJitterTicks: number;
  /** Sichtkontakt der Polizei wird pro Spieler alle so viele Ticks geprüft. */
  observeTicks: number;
  /** Durch Kameras höchstens bis zu dieser Stufe, je Kamera einmal pro cameraCooldownTicks. */
  cameraMaxHeat: number;
  cameraCooldownTicks: number;
  /** Kameras: Reichweite (m), halber Öffnungswinkel (Grad), Strahlen pro Sekunde. */
  cameraRange: number;
  cameraHalfAngleDeg: number;
  cameraRaysPerSecond: number;
  /** Kleidungswechsel: Dauer und Abklingzeit in Ticks. */
  outfitTicks: number;
  outfitCooldownTicks: number;
  /** Nach so vielen Ticks ohne Verbindung gilt ein Gesuchter als verhaftet (Kapitel 9). */
  disconnectArrestTicks: number;
  /**
   * Fahrzeugwechsel (docs/design/M5.md 4.10): So lange muss der Spieler bei einer Prüfung schon
   * unbeobachtet im neuen Fahrzeug sitzen. Kürzer hieße: einsteigen, kurz warten, Stufe weg.
   */
  vehicleSwapUnseenTicks: number;
  /** Abklingzeit des Fahrzeugwechsels: höchstens einmal in so vielen Ticks eine Stufe weniger. */
  vehicleSwapCooldownTicks: number;
}

/** Einsatzzuteilung und Hubschrauber (docs/design/M4.md 4.5). */
export interface DispatchLimits {
  maxIncidents: number;
  /** Neu gerechnet wird spätestens alle so viele Ticks. */
  reassignTicks: number;
  /** Ein freier Polizist mit so vielen Ticks Sichtkontakt rückt nach. */
  joinSightTicks: number;
  /** Die letzte Sichtung wird höchstens so oft erneuert. */
  lastSeenTicks: number;
  /** Nach so vielen Ticks ohne Sichtung ruht der Einsatz. */
  quietTicks: number;
  /** Rastergröße für Entfernungen und den Ort von Schüssen (m). */
  cellSize: number;
  helicopterRadius: number;
  helicopterHeight: number;
  helicopterSpeed: number;
  helicopterConeRadius: number;
  helicopterCheckTicks: number;
  helicopterLingerTicks: number;
  helicopterMaxRays: number;
}

/** Delikte (docs/design/M4.md 4.6). Dauer, Inhalt und Nachfüllzeit je Ziel stehen in loop.server.ts. */
export interface CrimeLimits {
  /** Reichweite (m) für Aufbrechen und Nehmen. */
  range: number;
  /** So lange bleibt ein offenes Ziel offen. */
  openTicks: number;
  /** So lange laufen Alarm-Bit und Alarm-Ton. */
  alarmTicks: number;
  /** Höchstens so viele Stücke pro Delikt (wie die Datenbank). */
  maxItems: number;
  /** Höchster Wert eines Stücks (wie die Datenbank). */
  maxItemValue: number;
}

/** Beute und Taschen (docs/design/M4.md 4.7). */
export interface LootLimits {
  /** Heiße Ware ab einem getragenen Wert über diesem (Kapitel 3, Startwert). */
  hotValue: number;
  /** DropLoot höchstens einmal pro so vielen Ticks. */
  dropCooldownTicks: number;
  /** Eine Tasche verfällt nach so vielen Ticks (3 Minuten, Kapitel 6). */
  bagTicks: number;
  /** Aufheben dauert die Summe der takeTicks, höchstens so lange. */
  pickupMaxTicks: number;
  /** Sicherstellen einer Tasche durch die Polizei. */
  seizeTicks: number;
  /** Höchstens so viele Taschen mit Sichtprüfung. */
  maxBags: number;
  /** Ohne Sichtprüfung gilt für eine Tasche PVS bis zu dieser Entfernung (m). */
  bagPvsRange: number;
  /** Eine Taschen-ID wird so lange nach dem Verschwinden nicht neu vergeben. */
  bagIdReuseTicks: number;
}

/** Extraction (docs/design/M4.md 4.8). Dauer in ROUND/EXTRACT (packages/sim). */
export interface ExtractLimits {
  /** Senkrechter Abstand zur Zone (m). */
  heightRange: number;
  /** Punkt 6: höchstens so viel Gewicht (0,1 kg) und Volumen (0,1 l). */
  smallMaxWeight: number;
  smallMaxVolume: number;
  /** Meldung an dispatch pro Spieler und Punkt höchstens so oft. */
  reportCooldownTicks: number;
  /** Fertig frühestens so viele Ticks nach der letzten eigenen Wirkung (8.4 Regel 1). */
  effectDelayTicks: number;
}

/** Einsatzregeln, Prämien und Gehalt (docs/design/M4.md 4.9 und 4.10). */
export interface BountyLimits {
  /** Grundprämie pro Heat-Stufe. */
  baseCash: number;
  /** Belagerung: Umkreis (m) um einen Extraction-Punkt und Ticks bis zum Verlust der Prämie. */
  siegeRange: number;
  siegeTicks: number;
  /** Nach Ergeben Prämie nur mit so vielen Ticks Sichtkontakt des Paars (oder Heat ≥ 2). */
  surrenderSightTicks: number;
  /** Gehalt pro aktiver Minute und höchstens so viele Minuten pro Runde. */
  salaryPerMinute: number;
  salaryMaxMinutes: number;
  /** Eine Minute ist aktiv mit so vielen neuen Rasterzellen (in den letzten cellMemoryMinutes). */
  activeCells: number;
  cellMemoryMinutes: number;
  /** Spawn-Schutz und Vergeltung unter Räubern (4.9). */
  spawnProtectTicks: number;
  retaliationTicks: number;
  /** Ein Schuss, der näher als nearMissRange (m) am Träger vorbeigeht, zählt als Beschuss. */
  nearMissRange: number;
  /** Im Umkreis (m) um die 6 Extraction-Punkte kein Schaden unter Räubern. */
  extractSafeRange: number;
  /** Entschädigung nach einem Absturz (5.5) und wie oft in 24 Stunden. */
  compensationCash: number;
  compensationPerDay: number;
}

/**
 * Zeitbudget für die Aktionen aus M4 (docs/design/M4.md 2.2): Take so oft pro Sekunde, jede
 * andere neue Aktion einmal pro Sekunde. Darüber: rate_limit.
 */
export interface ActionRateLimits {
  takePerSecond: number;
  otherPerSecond: number;
  /** Seit M5: CallVehicle, Siren, Roadblock und SpikeStrip, jede mit eigenem Budget. */
  vehiclePerSecond: number;
}

/** Fahrzeuge (docs/design/M5.md 4.2). Zeiten in Ticks, Strecken in Metern, Tempi in m/s. */
export interface VehicleLimits {
  /** Höchstens so viele Spielerfahrzeuge (mit Sperren) und voll simulierte NPC-Fahrzeuge. */
  maxPlayerVehicles: number;
  maxSimulatedNpc: number;
  enterTicks: number;
  doorRange: number;
  enterMaxSpeed: number;
  exitMaxSpeed: number;
  garageTicks: number;
  garageRange: number;
  garageCooldownTicks: number;
  /** Schlafen: so lange unter sleepSpeed ohne Fahrer. */
  sleepTicks: number;
  sleepSpeed: number;
  /** Schaden eines Schusses auf die Karosserie: Waffenschaden mal shotFactor. */
  shotFactor: number;
  /** Schadensstufen: ab damagedBelow beschädigt, ab heavyBelow schwer (Gesundheit 0..100). */
  damagedBelow: number;
  heavyBelow: number;
  /** Abräumen: Wrack, leeres Spielerfahrzeug ohne Team in emptyTeamRange, in Sperrflächen. */
  wreckClearTicks: number;
  emptyClearTicks: number;
  emptyTeamRange: number;
  blockedClearTicks: number;
  /** Sperrfläche um die Mitte eines Extraction-Punkts. */
  extractionBlockRange: number;
}

/** Kollisionen (4.3). */
export interface CollisionLimits {
  maxPairsPerTick: number;
  /** Anteil an der Annäherung, ab dem jemand Rammer ist. */
  ramShare: number;
  /** Fahrzeug gegen Figur: ab diesem Tempo-Unterschied Betäubung, ihre Dauer, die Sperrfrist. */
  stunSpeed: number;
  stunTicks: number;
  ramImmuneTicks: number;
  /** So lange bleibt der Rammer für das Opfer sichtbar (interest.force). */
  forceTicks: number;
}

/** NPC-Verkehr (4.4). */
export interface TrafficLimits {
  planVehicles: number;
  parkingSpots: number;
  maxDriving: number;
  maxParked: number;
  activationRange: number;
  maxSimulated: number;
  maxShadows: number;
  /** Nach so vielen Ticks Ruhe geht ein gestörtes NPC-Fahrzeug zurück auf den Plan. */
  calmTicks: number;
  /** Wer den Plan so lange nicht erreicht, wird entfernt. */
  returnTimeoutTicks: number;
  /** Tempo beim Aufholen in Prozent des Plans. */
  returnSpeedPct: number;
  /** NPC-Übertragung endet hier, auch wenn die Sichtweite größer ist. */
  transmitRange: number;
  /** Ein Drittel der Instanzen pro Tick (10 Hz). */
  updateEveryTicks: number;
}

/** Passanten und Zeugen (4.5). */
export interface PedLimits {
  planPedestrians: number;
  maxInstances: number;
  witnessRange: number;
  witnessCheckTicks: number;
  witnessRaysPerSecond: number;
  fleeTicks: number;
  reportTicks: number;
  /** Durch Zeugen steigt Heat höchstens bis hierher, pro Täter einmal in witnessCooldownTicks. */
  witnessMaxHeat: number;
  witnessCooldownTicks: number;
  transmitRange: number;
  /** Bis hierher Stufe 2, darüber Stufe 3. */
  tier2Range: number;
}

/** Autodiebstahl und Taschendiebstahl (4.6). Wahrscheinlichkeiten in Prozent. */
export interface StreetLimits {
  hotwireTicks: number;
  alarmPct: number;
  alarmSoundTicks: number;
  maxLootVehicles: number;
  expireTicks: number;
  seizeTicks: number;
  /** Verhaftung: Diebesgut, das der Verhaftete so kurz vorher in dieser Nähe verließ. */
  arrestRecentTicks: number;
  arrestRange: number;
  /** Extraction mit dem Fahrzeug nur bis zu diesem Tempo. */
  extractMaxSpeed: number;
  pickTicks: number;
  pickRange: number;
  /** Blickfeld des Passanten (halber Winkel in Grad): Darin bemerkt er jeden Versuch. */
  pickFovDeg: number;
  pickNoticePct: number;
  pickCashMin: number;
  pickCashMax: number;
  /** Gewicht eines Stücks in 0,1 kg. */
  pickWeight: number;
}

/** Sirene, Straßensperre, Nagelgurt (4.7). */
export interface PtoolsLimits {
  /** Mindestrang für Sperre und Nagelgurt (0 bis M6, Frage 10.2.10). */
  minRank: number;
  siteRange: number;
  siteRefreshTicks: number;
  siteMinHeat: number;
  /** Abstand einer gültigen Stelle zu Spawns, Wachen und Extraction-Punkten. */
  siteClearance: number;
  maxBlocksPerShard: number;
  blockCooldownTicks: number;
  blockDelayTicks: number;
  blockWaitTicks: number;
  blockTicks: number;
  blockAfterIncidentTicks: number;
  maxStripsPerCop: number;
  maxStripsPerShard: number;
  stripLayTicks: number;
  stripArmTicks: number;
  stripCooldownTicks: number;
  stripTicks: number;
  stripAfterHitTicks: number;
  stripLength: number;
  stripWidth: number;
  stripAhead: number;
  stripLaneRange: number;
  /** Platz um den Gurt, in dem keine Figur und kein Fahrzeug stehen darf. */
  stripClearance: number;
}

/** Tageszeit und Wetter (4.8). */
export interface EnvLimits {
  /** Länge eines Wetter-Abschnitts. */
  sectionMinTicks: number;
  sectionMaxTicks: number;
  clearPct: number;
  rainPct: number;
  fogPct: number;
  /** Env geht zusätzlich in diesem Abstand an alle. */
  broadcastTicks: number;
  /** Mündungsfeuer und Licht: Wer in den letzten so vielen Ticks geschossen hat, hat Licht. */
  lightTicks: number;
}

/** Überschreibungen der Grenzwerte: Jede Gruppe darf einzeln und teilweise angegeben werden. */
export type LimitOverrides = Partial<Omit<Limits, LimitGroup>> & {
  [Group in LimitGroup]?: Partial<Limits[Group]>;
};

/** Standardwerte mit den Überschreibungen, Gruppe für Gruppe zusammengeführt. */
export function resolveLimits(overrides: LimitOverrides = {}): Limits {
  return {
    ...DEFAULT_LIMITS,
    ...overrides,
    violationWeights: { ...DEFAULT_LIMITS.violationWeights, ...overrides.violationWeights },
    fog: { ...DEFAULT_LIMITS.fog, ...overrides.fog },
    interact: { ...DEFAULT_LIMITS.interact, ...overrides.interact },
    sound: { ...DEFAULT_LIMITS.sound, ...overrides.sound },
    round: { ...DEFAULT_LIMITS.round, ...overrides.round },
    ledger: { ...DEFAULT_LIMITS.ledger, ...overrides.ledger },
    heat: { ...DEFAULT_LIMITS.heat, ...overrides.heat },
    dispatch: { ...DEFAULT_LIMITS.dispatch, ...overrides.dispatch },
    crime: { ...DEFAULT_LIMITS.crime, ...overrides.crime },
    loot: { ...DEFAULT_LIMITS.loot, ...overrides.loot },
    extract: { ...DEFAULT_LIMITS.extract, ...overrides.extract },
    bounty: { ...DEFAULT_LIMITS.bounty, ...overrides.bounty },
    actionRates: { ...DEFAULT_LIMITS.actionRates, ...overrides.actionRates },
    vehicle: { ...DEFAULT_LIMITS.vehicle, ...overrides.vehicle },
    collision: { ...DEFAULT_LIMITS.collision, ...overrides.collision },
    traffic: { ...DEFAULT_LIMITS.traffic, ...overrides.traffic },
    ped: { ...DEFAULT_LIMITS.ped, ...overrides.ped },
    street: { ...DEFAULT_LIMITS.street, ...overrides.street },
    ptools: { ...DEFAULT_LIMITS.ptools, ...overrides.ptools },
    env: { ...DEFAULT_LIMITS.env, ...overrides.env },
  };
}

export const DEFAULT_LIMITS: Limits = {
  helloTimeoutTicks: 150,
  inputTimeoutTicks: 300,
  maxPendingConnections: 64,
  maxFutureTicks: 8,
  earlyGraceTicks: 90,
  serverLateTicks: 2,
  maxBacklogTicks: 30,
  inputBucketCapacity: 300,
  inputBucketRefillPerTick: 1.05,
  actionBucketCapacity: 10,
  actionBucketRefillPerTick: 5 / 30,
  reconnectHoldTicks: 60 * 30,
  ackPauseTicks: 15,
  ackMaxLagTicks: 45,
  ackKickTicks: 150,
  violationKickScore: 30,
  violationDecayPerTick: 1 / 30,
  violationWeights: {
    rateLimit: 1,
    inputEarly: 0.25,
    seqReplay: 5,
    ackInvalid: 5,
    targetUnknown: 2,
  },
  maxSendBufferBytes: 16 * 1024,
  statsIntervalTicks: 10 * 30,
  fog: {
    nearRange: 60,
    tier0Range: 150,
    invalidRange: 150,
    workerDownRange: 150,
    raysPerPass: 2000,
    passAbortMs: 8,
    raysGuaranteed: 40,
    viewerPhases: 3,
    lingerTicks: 9,
    staleTicks: 9,
    workerDownTicks: 30,
    leadBaseMs: 200,
    leadMinMs: 250,
    leadMaxMs: 400,
    leadSpeed: 7,
    widenShoulder: 0.25,
    widenMs: 150,
    handleTtlTicks: 150,
    handleReuseTicks: 300,
    forceTicks: 90,
    muzzleFlashTicks: 30,
    invalidResetTicks: 30,
    auditTicks: 15,
    deadVisibleTicks: 60,
    passBudgetMs: 10,
    slowIntervalTicks: 6,
  },
  interact: {
    unknownTargetTicks: 300,
    effectHideTicks: 90,
    maxContainerItems: 12,
  },
  sound: {
    rangeSprint: 25,
    rangeWalk: 12,
    rangeShot: 200,
    rangeTaser: 30,
    rangeDoor: 15,
    rangeHide: 10,
    stepTicksSprint: 10,
    stepTicksWalk: 15,
    offsetTicks: 90,
    // 11,25° in Protokoll-Einheiten (65536 = 360°)
    angleOffsetMax: 2048,
    rangeFactorSpread: 0.15,
    nearRange: 15,
    midRange: 50,
    maxPerTick: 6,
    alarmRange: 120,
    helicopterRange: 250,
  },
  // Startwerte aus docs/design/M4.md 10.3 und den Tabellen in Abschnitt 4.
  round: {
    maxActive: 80,
    scoreboardTicks: 300,
    enterTimeoutTicks: 300,
    endKickTicks: 150,
    closeTimeoutMs: 5 * 60 * 1000,
    heartbeatMs: 10_000,
  },
  ledger: {
    connections: 4,
    maxOpen: 256,
    staleTicks: 150,
    timeoutMs: 2000,
    retryBaseMs: 100,
    retryMaxMs: 3200,
    maxNewPerPump: 16,
    alarmMs: 2000,
  },
  heat: {
    checkTicks: 600,
    checkJitterTicks: 150,
    observeTicks: 6,
    cameraMaxHeat: 3,
    cameraCooldownTicks: 1800,
    cameraRange: 25,
    cameraHalfAngleDeg: 35,
    cameraRaysPerSecond: 200,
    outfitTicks: 120,
    outfitCooldownTicks: 3600,
    disconnectArrestTicks: 1800,
    vehicleSwapUnseenTicks: 150,
    vehicleSwapCooldownTicks: 3600,
  },
  dispatch: {
    maxIncidents: 32,
    reassignTicks: 150,
    joinSightTicks: 90,
    lastSeenTicks: 60,
    quietTicks: 2700,
    cellSize: 32,
    helicopterRadius: 40,
    helicopterHeight: 80,
    helicopterSpeed: 20,
    helicopterConeRadius: 60,
    helicopterCheckTicks: 15,
    helicopterLingerTicks: 1800,
    helicopterMaxRays: 8,
  },
  crime: {
    range: 2,
    openTicks: 1800,
    alarmTicks: 900,
    maxItems: 12,
    maxItemValue: 50_000,
  },
  loot: {
    hotValue: 20_000,
    dropCooldownTicks: 150,
    bagTicks: 5400,
    pickupMaxTicks: 180,
    seizeTicks: 90,
    maxBags: 48,
    bagPvsRange: 30,
    bagIdReuseTicks: 1800,
  },
  extract: {
    heightRange: 3,
    smallMaxWeight: 100,
    smallMaxVolume: 300,
    reportCooldownTicks: 1800,
    effectDelayTicks: 90,
  },
  bounty: {
    baseCash: 300,
    siegeRange: 80,
    siegeTicks: 1800,
    surrenderSightTicks: 600,
    salaryPerMinute: 60,
    salaryMaxMinutes: 40,
    activeCells: 3,
    cellMemoryMinutes: 5,
    spawnProtectTicks: 240,
    retaliationTicks: 1800,
    nearMissRange: 1.5,
    extractSafeRange: 80,
    compensationCash: 500,
    compensationPerDay: 3,
  },
  actionRates: {
    takePerSecond: TAKE_ACTIONS_PER_SECOND,
    otherPerSecond: OTHER_ACTIONS_PER_SECOND,
    vehiclePerSecond: VEHICLE_ACTIONS_PER_SECOND,
  },
  vehicle: {
    maxPlayerVehicles: 120,
    maxSimulatedNpc: 20,
    enterTicks: VEHICLE_ACT.enterTicks,
    doorRange: VEHICLE_ACT.doorRange,
    enterMaxSpeed: VEHICLE_ACT.enterMaxSpeed,
    exitMaxSpeed: VEHICLE_ACT.exitMaxSpeed,
    garageTicks: STREET_ACT.garageTicks,
    garageRange: STREET_ACT.garageRange,
    garageCooldownTicks: 1800,
    sleepTicks: 60,
    sleepSpeed: 0.05,
    shotFactor: 0.5,
    damagedBelow: 60,
    heavyBelow: 30,
    wreckClearTicks: 1800,
    emptyClearTicks: 9000,
    emptyTeamRange: 150,
    blockedClearTicks: 600,
    extractionBlockRange: 15,
  },
  collision: {
    maxPairsPerTick: 256,
    ramShare: 0.6,
    stunSpeed: 6,
    stunTicks: 60,
    ramImmuneTicks: 240,
    forceTicks: 90,
  },
  traffic: {
    planVehicles: 480,
    parkingSpots: 300,
    maxDriving: 120,
    maxParked: 80,
    activationRange: 200,
    maxSimulated: 20,
    maxShadows: 48,
    calmTicks: 300,
    returnTimeoutTicks: 1800,
    returnSpeedPct: 130,
    transmitRange: 200,
    updateEveryTicks: 3,
  },
  ped: {
    planPedestrians: 900,
    maxInstances: 200,
    witnessRange: 20,
    witnessCheckTicks: 15,
    witnessRaysPerSecond: 100,
    fleeTicks: 300,
    reportTicks: 150,
    witnessMaxHeat: 2,
    witnessCooldownTicks: 900,
    transmitRange: 200,
    tier2Range: 80,
  },
  street: {
    hotwireTicks: VEHICLE_ACT.hotwireTicks,
    alarmPct: 40,
    alarmSoundTicks: 600,
    maxLootVehicles: 24,
    expireTicks: 5400,
    seizeTicks: STREET_ACT.seizeVehicleTicks,
    arrestRecentTicks: 300,
    arrestRange: 15,
    extractMaxSpeed: 1,
    pickTicks: STREET_ACT.pickpocketTicks,
    pickRange: STREET_ACT.pickpocketRange,
    pickFovDeg: 60,
    pickNoticePct: 30,
    pickCashMin: 40,
    pickCashMax: 120,
    pickWeight: 1,
  },
  ptools: {
    minRank: 0,
    siteRange: 400,
    siteRefreshTicks: 30,
    siteMinHeat: 3,
    siteClearance: 50,
    maxBlocksPerShard: 6,
    blockCooldownTicks: 2700,
    blockDelayTicks: 150,
    blockWaitTicks: 150,
    blockTicks: 3600,
    blockAfterIncidentTicks: 300,
    maxStripsPerCop: 2,
    maxStripsPerShard: 64,
    stripLayTicks: STREET_ACT.spikeLayTicks,
    stripArmTicks: STREET_ACT.spikeArmTicks,
    stripCooldownTicks: 2700,
    stripTicks: 3600,
    stripAfterHitTicks: 150,
    stripLength: 6,
    stripWidth: 0.4,
    stripAhead: 1.5,
    stripLaneRange: 4,
    stripClearance: 1,
  },
  env: {
    sectionMinTicks: 3600,
    sectionMaxTicks: 10800,
    clearPct: 60,
    rainPct: 25,
    fogPct: 15,
    broadcastTicks: 900,
    lightTicks: 30,
  },
};
