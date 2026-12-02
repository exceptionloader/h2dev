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
