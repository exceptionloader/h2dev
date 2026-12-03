import type { Side } from '@heatrush/content';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Symbole als Pfade in einem 24er-Raster. Sie werden als SVG-Elemente gebaut (nie als HTML-Text)
 * und stecken im Code, weil im Discord-iframe nichts von fremden Adressen geladen werden darf.
 *
 * Jede Seite hat eine eigene Form: Crew eine Raute mit Sehschlitz (Maske), Polizei ein Schild
 * mit Stern. So sind die Seiten auch ohne Farbe zu unterscheiden (Prompt 6a, Barrierefreiheit).
 */
const PATHS = {
  crew: 'M12 2 22 12 12 22 2 12Z M7 10.5h10v3H7Z',
  police:
    'M12 2 20 5v6c0 5-3.4 9.2-8 11-4.6-1.8-8-6-8-11V5Z M12 7.2l1.3 2.9 3.2.3-2.4 2.1.7 3.1-2.8-1.7-2.8 1.7.7-3.1-2.4-2.1 3.2-.3Z',
  gear: 'M10 2h4l.6 2.7 1.9.8 2.4-1.5 2.8 2.8-1.5 2.4.8 1.9 2.7.6v4l-2.7.6-.8 1.9 1.5 2.4-2.8 2.8-2.4-1.5-1.9.8L14 22h-4l-.6-2.7-1.9-.8-2.4 1.5-2.8-2.8 1.5-2.4-.8-1.9L.3 14v-4L3 9.4l.8-1.9-1.5-2.4 2.8-2.8 2.4 1.5 1.9-.8Z M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z',
  shield: 'M12 2 20 5v6c0 5-3.4 9.2-8 11-4.6-1.8-8-6-8-11V5Z',
  fire: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z M12 5.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13Z M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z',
  aim: 'M11 1h2v6h-2Z M11 17h2v6h-2Z M1 11h6v2H1Z M17 11h6v2h-6Z M12 10.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4Z',
  jump: 'M12 2 21 12h-5.5v10h-7V12H3Z',
  interact: 'M4 4h16v16H4Z M7 7v10h10V7Z M10 10h4v4h-4Z',
  surrender: 'M5 2h2.5v20H5Z M9 3h11l-3 4.5 3 4.5H9Z',
  reload:
    'M12 3a9 9 0 1 0 8.5 12h-2.7A6.5 6.5 0 1 1 12 5.5c1.7 0 3.3.7 4.5 1.8L13.5 10H21V2.5l-2.7 2.9A9 9 0 0 0 12 3Z',
  switchWeapon: 'M3 8h13V4.5L21.5 9.5 16 14.5V11H3Z M21 16H8v3.5L2.5 14.5 8 9.5V13h13Z',
  // M3: Ziele der Taste "interagieren", Geräusch-Arten und Teammitglieder. Jede Art hat eine
  // eigene Form, damit sie ohne Farbe zu unterscheiden ist.
  door: 'M6 2h12v20H6Z M8 4v16h8V4Z M13 11h2v2.5h-2Z',
  container: 'M3 9h18v11H3Z M5 11v7h14v-7Z M2 4h20v4H2Z M10 13h4v2h-4Z',
  hideSpot: 'M5 2h14v20H5Z M7 4v16h10V4Z M9 7h6v2H9Z',
  cuff: 'M7 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z M7 9.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z M17 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z M17 9.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z',
  leave: 'M3 3h9v2.5H5.5v13H12V21H3Z M13 7l7 5-7 5v-3.5H8v-3h5Z',
  step: 'M5 3h5v8H5Z M5 12.5h5V15H5Z M14 9h5v8h-5Z M14 18.5h5V21h-5Z',
  shot: 'M12 2 14 9 21 6 17 12 22 16 15 15.5 12 22 9 15.5 2 16 7 12 3 6 10 9Z',
  taser: 'M13 2 5 13.5h5L8.5 22 19 9.5h-5.5Z',
  team: 'M12 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8Z',
  // M4: Delikt-Ziele, Beute, Extraction, Einsatz, Runde und Menü. Wieder jede Art mit eigener Form.
  alarm:
    'M12 2a1.6 1.6 0 0 1 1.6 1.6v.6A6 6 0 0 1 18 10v5l2 3H4l2-3v-5a6 6 0 0 1 4.4-5.8v-.6A1.6 1.6 0 0 1 12 2Z M9.5 19.5h5a2.5 2.5 0 0 1-5 0Z',
  helicopter:
    'M2 3.5h20v1.8H2Z M11 5.3h2V8h-2Z M5 8h10a5 5 0 0 1 0 10H8a3 3 0 0 1-3-3Z M15 11h4l3-2.5v3.5l-3 2h-4Z M6 19.5h13V21H6Z',
  register:
    'M3 11h18v10H3Z M5 13v6h14v-6Z M6 3h8v6H6Z M8 5v2h4V5Z M15.5 6h3.5v5h-3.5Z M8 15h8v2H8Z',
  atm: 'M4 2h16v20H4Z M6 4v6h12V4Z M7 12.5h10v2H7Z M9 17h6v3H9Z',
  bag: 'M5 7h14l1.5 14h-17Z M9 7a3 3 0 0 1 6 0h-1.8a1.2 1.2 0 0 0-2.4 0Z',
  heat: 'M12 2c1 3.5 5.5 5.5 5.5 11a5.5 5.5 0 0 1-11 0c0-2.6 1.3-4.2 2.6-5.4.2 1.8.9 2.8 2 3.3C10.6 8.5 10.8 5.4 12 2Z',
  extract: 'M12 2 19 9h-4.5v6h-5V9H5Z M3 17h18v5H3Z M5 19v1h14v-1Z',
  camera: 'M2 7h13v8H2Z M15 9.5l6-3v9l-6-3Z M5 17h3v5H5Z',
  clock:
    'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z M12 4.5a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15Z M11 6.5h2v5.1l3.6 2.1-1 1.7L11 12.8Z',
  outfit: 'M8 2 2.5 5.2l2.2 5 2.3-1.1V22h10V9.1l2.3 1.1 2.2-5L16 2a4 4 0 0 1-8 0Z',
  drop: 'M11 2h2v9.2l3-3 1.4 1.4-5.4 5.4-5.4-5.4L8 8.2l3 3Z M3 17h18v5H3Z',
  incident: 'M12 2 23 21H1Z M12 6.5 4.5 19h15Z M11 10h2v5h-2Z M11 16h2v2h-2Z',
  locker: 'M4 2h16v20H4Z M6 4v16h12V4Z M8 6h8v1.6H8Z M8 9.5h8v1.6H8Z M14 14h2v3h-2Z',
  cash: 'M2 6h20v12H2Z M4 8v8h16V8Z M12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Z',
  shop: 'M3 3h18l-1.5 6.5h-15Z M5 11h14v10H5Z M7 13v6h4v-6Z M13 13h4v3h-4Z',
  // M5: Fahrzeuge, Geräusche des Verkehrs, Polizei-Werkzeuge, Karte, Wetter und Leistung.
  car: 'M5 6h14l2.5 6H22v6h-2.5a2.5 2.5 0 0 1-5 0h-5a2.5 2.5 0 0 1-5 0H2v-6h.5Z M6.5 8l-1.6 4h14.2l-1.6-4Z',
  engine: 'M4 8h3V6h8v2h3l3 3v6h-3l-2 2H7l-3-3Z M7 10v6.5l1.2 1.2h8.6l1.2-1.2V10Z M10 11h4v4h-4Z',
  siren:
    'M8 10a4 4 0 0 1 8 0v7H8Z M5 17h14v4H5Z M11 2h2v4h-2Z M3.5 5.2l1.4-1.4 2.8 2.8-1.4 1.4Z M16.3 6.6l2.8-2.8 1.4 1.4-2.8 2.8Z',
  crash: 'M12 2l2.5 6.5L21 6l-3.5 6 4.5 4-6.5.5L14 22l-2.5-5-4.5 4 .5-6.5L2 12l6-1.5L5 4l6 3Z',
  tires:
    'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z M12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10Z M12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
  wrench:
    'M14.5 2a5.5 5.5 0 0 0-5.2 7.3L2 16.6 7.4 22l7.3-7.3A5.5 5.5 0 0 0 22 9.5l-3.4 3.4-3.5-1-1-3.5L17.5 5A5.5 5.5 0 0 0 14.5 2Z',
  roadblock:
    'M2 9h20v6H2Z M5 9l3 6h2.5l-3-6Z M11 9l3 6h2.5l-3-6Z M4 15h2.5v6H4Z M17.5 15H20v6h-2.5Z',
  spike: 'M2 15h20v4H2Z M3 15l2-6 2 6Z M8 15l2-6 2 6Z M13 15l2-6 2 6Z M18 15l2-6 2 6Z',
  garage: 'M2 9 12 3l10 6v13h-3V11H5v11H2Z M7 13h10v2H7Z M7 17h10v2H7Z',
  map: 'M2 5l6-2 8 3 6-2v15l-6 2-8-3-6 2Z M8 5.5v12.6l8 3V8.4Z',
  rain: 'M7 3h10a5 5 0 0 1 0 10H7A5 5 0 0 1 7 3Z M6 15h2l-1.5 5h-2Z M11 15h2l-1.5 5h-2Z M16 15h2l-1.5 5h-2Z',
  fog: 'M3 6h18v2H3Z M5 10.5h14v2H5Z M3 15h18v2H3Z M6 19.5h12v2H6Z',
  sun: 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z M11 1h2v4h-2Z M11 19h2v4h-2Z M1 11h4v2H1Z M19 11h4v2h-4Z',
  moon: 'M14 2a10 10 0 1 0 8 15.5A8 8 0 0 1 14 2Z',
  pickpocket: 'M6 3h9l1 4H5Z M4 8h13v13H4Z M14 11h7v3h-7Z M18 9l3 3.5-3 3.5Z',
  gauge:
    'M12 4a10 10 0 0 0-10 10v3h20v-3A10 10 0 0 0 12 4Z M12 6.5a7.5 7.5 0 0 1 7.5 8H4.5a7.5 7.5 0 0 1 7.5-8Z M11 9l2 0-.5 5h-1Z',
} as const;

export type IconName = keyof typeof PATHS;

/**
 * Baut ein Symbol. Es ist rein dekorativ (aria-hidden): Neben jedem Symbol steht immer auch
 * Text oder ein aria-label am Knopf.
 */
export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('icon', `icon-${name}`);
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', PATHS[name]);
  // Innere Formen werden ausgespart (Sehschlitz, Stern, Loch im Zahnrad).
  path.setAttribute('fill-rule', 'evenodd');
  svg.append(path);
  return svg;
}

export function sideIcon(side: Side): SVGSVGElement {
  return icon(side === 'police' ? 'police' : 'crew');
}
