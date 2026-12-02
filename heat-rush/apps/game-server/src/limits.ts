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
   * Maximale Länge der Eingabe-Warteschlange pro Spieler. Ist sie voll, fällt die älteste
   * Eingabe heraus. Das ist kein Verstoß (passiert auch nach Netzwerkhängern), bringt aber
   * auch keinen Vorteil.
   */
  maxInputQueue: number;
  /**
   * Maximale Zahl angesparter Simulationsschritte. Pro Tick kommt genau einer dazu.
   * Das begrenzt, wie viel Bewegung ein Client nach einer Verbindungspause "nachholen" kann
   * (6 Ticks = 200 ms), und macht Speedhacks wirkungslos: Mehr Eingaben als Zeit vergangen ist
   * werden nie simuliert.
   */
  maxCredits: number;
  /** Ticks ohne Eingabe, nach denen der Server die Figur selbst weiterrechnet (Schwerkraft). */
  starveGraceTicks: number;

  /**
   * Zeitbudget für Eingabe-Frames (Token-Bucket). Pro Tick kommt etwas mehr als ein Frame dazu
   * (Toleranz für leicht abweichende Uhren). Die Kapazität entspricht der Eingabe-Frist: Ein
   * ehrlicher Client darf nach einem Netzwerkhänger alle aufgestauten Frames auf einmal
   * schicken, ohne aufzufallen. Wer dauerhaft mehr Frames schickt, als Zeit vergangen ist
   * (Speedhack, Flooding), leert das Budget und sammelt Verstöße.
   */
  inputBucketCapacity: number;
  inputBucketRefillPerTick: number;

  /** Unbestätigte Snapshot-Ticks, ab denen keine neuen Snapshots mehr gesendet werden. */
  ackPauseTicks: number;
  /** Ticks ohne Fortschritt bei den Bestätigungen, nach denen getrennt wird. */
  ackKickTicks: number;

  /** Ab diesem Punktestand wird die Verbindung wegen Regelverstößen getrennt. */
  violationKickScore: number;
  /** Abbau des Punktestands pro Tick. */
  violationDecayPerTick: number;
  violationWeights: {
    rateLimit: number;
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
  maxInputQueue: 8,
  maxCredits: 6,
  starveGraceTicks: 6,
  inputBucketCapacity: 300,
  inputBucketRefillPerTick: 1.05,
  ackPauseTicks: 60,
  ackKickTicks: 150,
  violationKickScore: 30,
  violationDecayPerTick: 1 / 30,
  violationWeights: {
    rateLimit: 1,
    seqReplay: 5,
    ackInvalid: 5,
  },
  maxSendBufferBytes: 256 * 1024,
};
