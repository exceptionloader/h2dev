/**
 * Serverseitige Grenzwerte für Anti-Cheat und Missbrauchsschutz.
 * Diese Datei liegt bewusst nur im Server. Sie darf nie in ein Paket wandern, das der Client lädt.
 */
export interface Limits {
  /** Ticks, die eine neue Verbindung Zeit hat, ein gültiges Hello zu senden. */
  helloTimeoutTicks: number;
  /** Ticks ohne Eingabe-Frame, nach denen ein Spieler getrennt wird. */
  inputTimeoutTicks: number;
  /** Maximale Zahl gleichzeitig wartender, noch nicht angemeldeter Verbindungen. */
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
   * Zeitbudget für Eingabe-Frames (Token-Bucket). Pro Tick kommt etwas mehr als ein Frame dazu
   * (Toleranz für leicht abweichende Uhren). Die Kapazität entspricht der Eingabe-Frist: Ein
   * ehrlicher Client darf nach einem Netzwerkhänger alle aufgestauten Frames auf einmal
   * schicken, ohne aufzufallen. Wer dauerhaft mehr Frames schickt, als Zeit vergangen ist
   * (Flooding), leert das Budget und sammelt Verstöße.
   */
  inputBucketCapacity: number;
  inputBucketRefillPerTick: number;

  /**
   * Unbestätigte Snapshot-Ticks, ab denen keine neuen Snapshots mehr gesendet werden.
   * Der Sendepuffer zeigt nur den Stau bis zum nächsten Proxy, nicht bis zum Spieler. Maßgeblich
   * sind deshalb die Bestätigungen: Bleiben sie aus, pausiert der Server, statt Daten in eine
   * hängende Verbindung zu schieben.
   */
  ackPauseTicks: number;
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
  inputBucketCapacity: 300,
  inputBucketRefillPerTick: 1.05,
  ackPauseTicks: 15,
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
