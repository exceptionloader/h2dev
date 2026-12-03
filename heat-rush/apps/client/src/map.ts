/*
 * Karte der Stadt (docs/design/M5.md 6): Tab öffnet sie. Sie zeigt die Bezirke mit Namen, die
 * eigene Figur, das eigene Team und nur die Marken, die der Server ohnehin geschickt hat
 * (Self.Extract und die Einsatz-Karte), bei der Polizei im Dienstwagen die Sperr-Stellen aus
 * Self.Police. Was der Client nicht bekommt, kann die Karte nicht zeigen: Eine Karte mit mehr
 * Wissen ist kein Vorteil, weil das Wissen gar nicht ankommt.
 */
import type { LevelDef, TextKey } from '@heatrush/content';
import type { PoliceSite } from '@heatrush/protocol';
import { t } from './i18n';
import type { ExtractMark, IncidentCard } from './loop-model';
import { sitePosition } from './vehicle-model';

export interface MapFrame {
  self: { x: number; z: number; yaw: number } | null;
  team: readonly { x: number; z: number }[];
  extract: readonly ExtractMark[];
  incident: IncidentCard | null;
  sites: readonly PoliceSite[];
}

/** Rechteck der Karte in Metern (x0, x1, z0, z1). */
export interface MapBounds {
  x0: number;
  x1: number;
  z0: number;
  z1: number;
}

/** Fläche, die die Karte zeigt: Raster der Kacheln, sonst bounds, sonst ein fester Ausschnitt. */
export function mapBounds(level: LevelDef): MapBounds {
  if (level.tiled) {
    const size = 128;
    return {
      x0: level.tiled.originX,
      x1: level.tiled.originX + level.tiled.tilesX * size,
      z0: level.tiled.originZ,
      z1: level.tiled.originZ + level.tiled.tilesZ * size,
    };
  }
  const zone = level.bounds;
  if (zone) {
    return {
      x0: zone.center[0] - zone.halfExtents[0],
      x1: zone.center[0] + zone.halfExtents[0],
      z0: zone.center[2] - zone.halfExtents[2],
      z1: zone.center[2] + zone.halfExtents[2],
    };
  }
  return { x0: -100, x1: 100, z0: -100, z1: 100 };
}

/** Punkt der Welt auf der Karte: Norden (+z) oben. Das Seitenverhältnis bleibt erhalten. */
export function toMap(
  bounds: MapBounds,
  size: number,
  x: number,
  z: number,
): { px: number; py: number } {
  const span = Math.max(bounds.x1 - bounds.x0, bounds.z1 - bounds.z0);
  const scale = size / span;
  return { px: (x - bounds.x0) * scale, py: size - (z - bounds.z0) * scale };
}

const DISTRICT_COLORS = [
  '#3d5a80',
  '#98c1d9',
  '#ee6c4d',
  '#7d8597',
  '#81b29a',
  '#c9ada7',
  '#293241',
];

export class CityMap {
  readonly element: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly title: HTMLElement;
  private readonly bounds: MapBounds;
  private open = false;
  private lastDrawMs = -Infinity;

  constructor(
    parent: HTMLElement,
    private readonly level: LevelDef,
  ) {
    this.bounds = mapBounds(level);
    this.element = document.createElement('div');
    this.element.className = 'city-map';
    this.element.hidden = true;
    this.title = document.createElement('h2');
    this.canvas = document.createElement('canvas');
    this.canvas.width = 640;
    this.canvas.height = 640;
    this.element.append(this.title, this.canvas);
    parent.append(this.element);
  }

  get visible(): boolean {
    return this.open;
  }

  setOpen(open: boolean): void {
    if (open === this.open) return;
    this.open = open;
    this.element.hidden = !open;
    this.lastDrawMs = -Infinity;
  }

  /** Zeichnet höchstens zehnmal pro Sekunde, nur solange die Karte offen ist. */
  update(frame: MapFrame, nowMs: number): void {
    if (!this.open || nowMs - this.lastDrawMs < 100) return;
    this.lastDrawMs = nowMs;
    this.title.textContent = t('map.title');
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    const size = this.canvas.width;
    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = '#1b2a3a';
    ctx.fillRect(0, 0, size, size);
    this.drawDistricts(ctx, size);
    const point = (x: number, z: number) => toMap(this.bounds, size, x, z);

    for (const site of frame.sites) {
      const { x, z } = sitePosition(site);
      const { px, py } = point(x, z);
      ctx.fillStyle = '#ffd166';
      ctx.fillRect(px - 4, py - 4, 8, 8);
    }
    for (const mark of frame.extract) {
      const { px, py } = point(mark.x, mark.z);
      this.marker(ctx, px, py, '#4ade80', 'square');
    }
    const card = frame.incident;
    if (card && !card.ended) {
      const alarm = point(card.alarm.x, card.alarm.z);
      this.marker(ctx, alarm.px, alarm.py, '#ef4444', 'diamond');
      if (card.seen) {
        const seen = point(card.seen.x, card.seen.z);
        this.marker(ctx, seen.px, seen.py, '#f97316', 'ring');
      }
      if (card.extract) {
        const ex = point(card.extract.x, card.extract.z);
        this.marker(ctx, ex.px, ex.py, '#4ade80', 'square');
      }
    }
    for (const mate of frame.team) {
      const { px, py } = point(mate.x, mate.z);
      this.marker(ctx, px, py, '#60a5fa', 'dot');
    }
    if (frame.self) {
      const { px, py } = point(frame.self.x, frame.self.z);
      // Pfeil in Blickrichtung: Form statt Farbe (Kapitel 6a).
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(frame.self.yaw);
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#000000';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, -11);
      ctx.lineTo(7, 8);
      ctx.lineTo(0, 4);
      ctx.lineTo(-7, 8);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      ctx.restore();
    }
    this.legend(ctx, size, frame);
  }

  private drawDistricts(ctx: CanvasRenderingContext2D, size: number): void {
    const districts = this.level.districts ?? [];
    ctx.font = '600 15px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    districts.forEach((district, index) => {
      ctx.fillStyle = DISTRICT_COLORS[index % DISTRICT_COLORS.length] ?? '#555555';
      let labelX = 0;
      let labelZ = 0;
      let largest = -1;
      for (const zone of district.area) {
        const a = toMap(
          this.bounds,
          size,
          zone.center[0] - zone.halfExtents[0],
          zone.center[2] + zone.halfExtents[2],
        );
        const b = toMap(
          this.bounds,
          size,
          zone.center[0] + zone.halfExtents[0],
          zone.center[2] - zone.halfExtents[2],
        );
        ctx.globalAlpha = 0.55;
        ctx.fillRect(a.px, a.py, b.px - a.px, b.py - a.py);
        const area = zone.halfExtents[0] * zone.halfExtents[2];
        if (area > largest) {
          largest = area;
          labelX = zone.center[0];
          labelZ = zone.center[2];
        }
      }
      ctx.globalAlpha = 1;
      const label = toMap(this.bounds, size, labelX, labelZ);
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = 'rgba(0,0,0,0.7)';
      ctx.lineWidth = 3;
      const name = t(district.nameKey);
      ctx.strokeText(name, label.px, label.py);
      ctx.fillText(name, label.px, label.py);
    });
  }

  private marker(
    ctx: CanvasRenderingContext2D,
    px: number,
    py: number,
    color: string,
    shape: 'dot' | 'square' | 'diamond' | 'ring',
  ): void {
    ctx.fillStyle = color;
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 2;
    ctx.beginPath();
    if (shape === 'dot') ctx.arc(px, py, 6, 0, Math.PI * 2);
    else if (shape === 'square') ctx.rect(px - 6, py - 6, 12, 12);
    else if (shape === 'diamond') {
      ctx.moveTo(px, py - 8);
      ctx.lineTo(px + 8, py);
      ctx.lineTo(px, py + 8);
      ctx.lineTo(px - 8, py);
      ctx.closePath();
    } else {
      ctx.arc(px, py, 8, 0, Math.PI * 2);
      ctx.stroke();
      return;
    }
    ctx.fill();
    ctx.stroke();
  }

  private legend(ctx: CanvasRenderingContext2D, size: number, frame: MapFrame): void {
    const entries: [TextKey, string, 'dot' | 'square' | 'diamond' | 'ring' | 'arrow'][] = [
      ['map.you', '#ffffff', 'arrow'],
      ['map.team', '#60a5fa', 'dot'],
    ];
    if (frame.extract.length > 0) entries.push(['map.extract', '#4ade80', 'square']);
    if (frame.incident && !frame.incident.ended) {
      entries.push(['map.incident', '#ef4444', 'diamond']);
      if (frame.incident.seen) entries.push(['map.lastSeen', '#f97316', 'ring']);
    }
    ctx.font = '13px system-ui, sans-serif';
    ctx.textAlign = 'left';
    let y = size - 12 - (entries.length - 1) * 20;
    for (const [key, color, shape] of entries) {
      if (shape === 'arrow') {
        ctx.fillStyle = color;
        ctx.fillRect(10, y - 5, 10, 10);
      } else {
        this.marker(ctx, 15, y, color, shape);
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillText(t(key), 28, y);
      y += 20;
    }
  }
}
