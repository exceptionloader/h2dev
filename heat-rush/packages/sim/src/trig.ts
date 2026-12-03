/**
 * Deterministischer Sinus/Kosinus für quantisierte Winkel (65536 Einheiten = 360°).
 *
 * Math.sin und Math.cos sind zwischen JavaScript-Engines (V8, JavaScriptCore, SpiderMonkey)
 * nicht bitgleich. Client-Prediction und Server müssen aber exakt dasselbe rechnen, sonst
 * entstehen ständig kleine Korrekturen. Diese Variante nutzt nur + - * / und ist damit auf
 * jeder IEEE-754-Plattform identisch. Der Fehler gegenüber dem echten Sinus liegt unter 1e-9.
 */
const QUARTER = 16384;
const RAD_PER_UNIT = 9.587379924285257e-5; // π / 32768

export function sinQ16(angle: number): number {
  const a = angle & 0xffff;
  const quadrant = a >>> 14;
  const rest = a & (QUARTER - 1);
  // Auf den ersten Quadranten [0, π/2] spiegeln
  const folded = (quadrant & 1) === 1 ? QUARTER - rest : rest;
  // Exakte Werte an den Achsen, damit Laufen entlang einer Achse keine Querbewegung erzeugt
  if (folded === 0) return 0;
  let s = 1;
  if (folded !== QUARTER) {
    const x = folded * RAD_PER_UNIT;
    const x2 = x * x;
    // Taylor-Reihe bis x^15 in Horner-Form
    s =
      x *
      (1 -
        (x2 / 6) *
          (1 -
            (x2 / 20) *
              (1 -
                (x2 / 42) *
                  (1 - (x2 / 72) * (1 - (x2 / 110) * (1 - (x2 / 156) * (1 - x2 / 210)))))));
  }
  return quadrant >= 2 ? -s : s;
}

export function cosQ16(angle: number): number {
  return sinQ16((angle + QUARTER) & 0xffff);
}
