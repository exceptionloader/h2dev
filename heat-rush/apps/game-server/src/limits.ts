/**
 * Serverseitige Grenzwerte für Anti-Cheat und Missbrauchsschutz.
 * Diese Datei liegt bewusst nur im Server. Sie darf nie in ein Paket wandern, das der Client lädt.
 */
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
  };

  /** Ab so vielen Bytes im Sendepuffer werden Snapshots für diesen Client ausgelassen. */
  maxSendBufferBytes: number;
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
  },
  maxSendBufferBytes: 16 * 1024,
};
