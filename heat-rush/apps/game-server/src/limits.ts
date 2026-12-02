/**
 * Serverseitige Grenzwerte für Anti-Cheat und Missbrauchsschutz.
 * Diese Datei liegt bewusst nur im Server. Sie darf nie in ein Paket wandern, das der Client lädt.
 */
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
}

/** Überschreibungen der Grenzwerte: Jede Gruppe darf einzeln und teilweise angegeben werden. */
export type LimitOverrides = Partial<
  Omit<Limits, 'violationWeights' | 'fog' | 'interact' | 'sound'>
> & {
  violationWeights?: Partial<Limits['violationWeights']>;
  fog?: Partial<FogLimits>;
  interact?: Partial<InteractLimits>;
  sound?: Partial<SoundLimits>;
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
  },
};
