/**
 * Bewegungsparameter. Client und Server nutzen exakt dieselben Werte.
 * Diese Werte sind nicht geheim: Ein Cheater kann sie im Client ändern, aber das ändert nur
 * seine eigene (falsche) Vorhersage. Maßgeblich ist immer die Simulation auf dem Server.
 */
export const MOVE = {
  walkSpeed: 4.5,
  sprintSpeed: 7,
  groundAccel: 60,
  airAccel: 12,
  gravity: 18,
  jumpSpeed: 6.2,
  /** Maximale Fallgeschwindigkeit in m/s. */
  terminalSpeed: 40,
} as const;

/**
 * Schleichen: Wer sich am Boden langsamer bewegt, macht kein Schritt-Geräusch. Es gibt dafür
 * keine Taste und kein Feld im Protokoll: Die Bewegungsachsen sind analog, der Client halbiert
 * sie auf Wunsch.
 */
export const SNEAK_SPEED = 2.0;

/**
 * Kollisionskörper der Spielfigur: ein achsenparalleler Quader, der sich nicht dreht.
 * Ein Quader liefert an Stufenkanten eindeutige Flächennormalen. Eine Kapsel rutscht dort ab
 * und macht Treppen bei langsamer Bewegung unzuverlässig. Trefferzonen (ab M2) sind davon
 * unabhängig.
 */
export const BODY = {
  halfWidth: 0.35,
  halfHeight: 0.9,
} as const;

export const CONTROLLER = {
  /** Abstand, den die Figur zu jeder Fläche hält. Verhindert, dass Körper sich berühren. */
  skin: 0.02,
  /** Höhe, die ohne Sprung überwunden wird (Treppenstufen), und Reichweite beim Bodenkontakt nach unten. */
  stepHeight: 0.35,
  /** Flächen mit normal.y unter diesem Wert sind zu steil zum Stehen. cos(46°) als Literal. */
  walkableNormalY: 0.6946583704589973,
  /** Maximale Zahl von Abgleit-Schritten pro Bewegung. */
  maxSlides: 4,
} as const;
