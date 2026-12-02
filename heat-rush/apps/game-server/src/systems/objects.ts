import { CONTAINER_KINDS, type DoorDef } from '@heatrush/content';
import {
  Activity,
  EventType,
  MAX_CONTENTS_ITEMS,
  ObjectState,
  SoundKind,
} from '@heatrush/protocol';
import { BODY, INTERACT, bodyOverlapsBox, type Vec3 } from '@heatrush/sim';
import { LOOT_TABLES } from '../content/loot';
import type { LootTable } from '../content/types';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import {
  isPlayerTarget,
  type ContainerObject,
  type DoorObject,
  type InteractDenied,
  type InteractStart,
  type InteractSystem,
  type InteractTarget,
  type MovementApi,
  type ObjectsSystem as ObjectsApi,
  type SoundSystem,
} from './api';

/** Achsenparalleler Quader, der eine Tür ganz enthält (bei einer gedrehten Tür größer als sie). */
export interface DoorBounds {
  center: Vec3;
  halfExtents: Vec3;
}

/**
 * Quader um eine Tür. Eine gedrehte Tür bekommt den kleinsten achsenparallelen Quader, der sie
 * enthält: Die Prüfung "steht jemand in der Tür" ist damit eher zu vorsichtig als zu locker.
 */
export function doorBounds(def: DoorDef): DoorBounds {
  const [cx, cy, cz] = def.center;
  const [hx, hy, hz] = def.halfExtents;
  const center = { x: cx, y: cy, z: cz };
  const rotation = def.rotation;
  if (!rotation) return { center, halfExtents: { x: hx, y: hy, z: hz } };
  const [qx, qy, qz, qw] = rotation;
  // Zeilen der Drehmatrix aus dem Quaternion, mit Beträgen: Ausdehnung pro Welt-Achse.
  const xx = Math.abs(1 - 2 * (qy * qy + qz * qz));
  const xy = Math.abs(2 * (qx * qy - qz * qw));
  const xz = Math.abs(2 * (qx * qz + qy * qw));
  const yx = Math.abs(2 * (qx * qy + qz * qw));
  const yy = Math.abs(1 - 2 * (qx * qx + qz * qz));
  const yz = Math.abs(2 * (qy * qz - qx * qw));
  const zx = Math.abs(2 * (qx * qz - qy * qw));
  const zy = Math.abs(2 * (qy * qz + qx * qw));
  const zz = Math.abs(1 - 2 * (qx * qx + qy * qy));
  return {
    center,
    halfExtents: {
      x: xx * hx + xy * hy + xz * hz,
      y: yx * hx + yy * hy + yz * hz,
      z: zx * hx + zy * hy + zz * hz,
    },
  };
}

/**
 * Liegt ein Punkt im Quader einer Tür, mit slack Metern Zugabe? Gerechnet im Koordinatensystem
 * der Tür, also auch für gedrehte Türen genau.
 */
export function pointInDoor(def: DoorDef, x: number, y: number, z: number, slack: number): boolean {
  let dx = x - def.center[0];
  let dy = y - def.center[1];
  let dz = z - def.center[2];
  const rotation = def.rotation;
  if (rotation) {
    // Zurückdrehen: transponierte Drehmatrix des Quaternions.
    const [qx, qy, qz, qw] = rotation;
    const lx =
      (1 - 2 * (qy * qy + qz * qz)) * dx +
      2 * (qx * qy + qz * qw) * dy +
      2 * (qx * qz - qy * qw) * dz;
    const ly =
      2 * (qx * qy - qz * qw) * dx +
      (1 - 2 * (qx * qx + qz * qz)) * dy +
      2 * (qy * qz + qx * qw) * dz;
    const lz =
      2 * (qx * qz + qy * qw) * dx +
      2 * (qy * qz - qx * qw) * dy +
      (1 - 2 * (qx * qx + qy * qy)) * dz;
    dx = lx;
    dy = ly;
    dz = lz;
  }
  return (
    Math.abs(dx) <= def.halfExtents[0] + slack &&
    Math.abs(dy) <= def.halfExtents[1] + slack &&
    Math.abs(dz) <= def.halfExtents[2] + slack
  );
}

const TOGGLE: InteractStart = Object.freeze({
  ticks: 1,
  activity: Activity.Open,
  range: INTERACT.range,
});
const OPEN_SMALL: InteractStart = Object.freeze({
  ticks: INTERACT.containerTicks.small,
  activity: Activity.Open,
  range: INTERACT.range,
});
const OPEN_LARGE: InteractStart = Object.freeze({
  ticks: INTERACT.containerTicks.large,
  activity: Activity.Open,
  range: INTERACT.range,
});
const DENIED_BUSY: InteractDenied = Object.freeze({ denied: 'busy' });
const DENIED_STATE: InteractDenied = Object.freeze({ denied: 'state' });
const DENIED_TARGET: InteractDenied = Object.freeze({ denied: 'target' });

/** Zugabe auf den Suchradius um eine Tür (Meter), damit das Raster niemanden am Rand auslässt. */
const DOORWAY_MARGIN = 0.1;

/**
 * Türen und Container (docs/design/M3.md 4.8). Besitzt ihren Zustand.
 *
 * - Tür: Interaktion mit 1 Tick Dauer. Sie schaltet um, wenn ihre Abklingzeit abgelaufen ist
 *   und beim Schließen keine Figur im Tür-Quader steht. Eine geschlossene Tür ist ein Verdecker
 *   in der SimWorld: Sie blockiert Bewegung, Schüsse und Sicht.
 * - Container: Öffnen dauert nach Größe 45 oder 90 Ticks, leer und voll gleich lang. Der Inhalt
 *   entsteht erst beim ersten Öffnen aus world.random und geht nur an den, der geöffnet hat.
 *   Vorher gibt es ihn nirgends, auch nicht im Server: Es gibt nichts auszulesen.
 */
export class ObjectsSystem implements ObjectsApi {
  readonly name = 'objects';
  private world!: World;
  private movement!: MovementApi;
  private sound: SoundSystem | undefined;
  /** Tür -> Tick, in dem sie zuletzt geschaltet wurde. */
  private readonly toggledAt = new Map<number, number>();
  private readonly bounds = new Map<number, DoorBounds>();
  /** Geöffnete Container mit ihrem Inhalt für den Rest der Runde. */
  private readonly contents = new Map<number, readonly number[]>();

  init(world: World): void {
    this.world = world;
    this.movement = world.system<MovementApi>('movement');
    this.sound = world.findSystem<SoundSystem>('sound');
    for (const object of world.objects.values()) {
      if (object.kind === 'door') this.bounds.set(object.id, doorBounds(object.def));
    }
    const interact = world.system<InteractSystem>('interact');
    interact.register('door', {
      begin: (player, target) => this.beginDoor(target),
      complete: (player, target) => this.toggleDoor(player, target),
    });
    interact.register('container', {
      begin: (player, target) => this.beginContainer(target),
      complete: (player, target) => this.openContainer(player, target),
    });
  }

  stateOf(id: number): ObjectState | undefined {
    const object = this.world.objects.get(id);
    if (!object) return undefined;
    switch (object.kind) {
      case 'door':
        return this.world.sim.isOccluderActive(id) ? ObjectState.Closed : ObjectState.Open;
      case 'container':
        return this.contents.has(id) ? ObjectState.Open : ObjectState.Closed;
      default:
        // Verstecke haben keinen Zustand, den jemand abfragen dürfte.
        return undefined;
    }
  }

  isDoorClosed(id: number): boolean {
    return this.world.objects.get(id)?.kind === 'door' && this.world.sim.isOccluderActive(id);
  }

  // -------------------------------------------------------------------------
  // Türen
  // -------------------------------------------------------------------------

  private beginDoor(target: InteractTarget): InteractStart | InteractDenied {
    if (!isDoor(target)) return DENIED_TARGET;
    // Abklingzeit pro Tür, nicht pro Spieler: Auch zu zweit lässt sich keine Tür flackern
    // lassen, um die Sichtbarkeitsberechnung zu beschäftigen.
    const last = this.toggledAt.get(target.id);
    if (last !== undefined && this.world.tick - last < INTERACT.doorCooldownTicks) {
      return DENIED_BUSY;
    }
    // Eine Tür schließt nie auf eine Figur: Niemand wird eingeklemmt oder in Geometrie gesetzt.
    if (!this.world.sim.isOccluderActive(target.id) && this.doorwayOccupied(target.id)) {
      return DENIED_STATE;
    }
    return TOGGLE;
  }

  private toggleDoor(player: Player, target: InteractTarget): void {
    // Dieselbe Prüfung wie beim Beginn: complete() verlässt sich nie auf einen früheren Stand.
    if (!isDoor(target) || 'denied' in this.beginDoor(target)) return;
    const sim = this.world.sim;
    sim.setOccluder(target.id, !sim.isOccluderActive(target.id));
    this.toggledAt.set(target.id, this.world.tick);
    this.sound?.noise(player, SoundKind.Door);
  }

  /** Steht eine Figur, die Teil der Welt ist, im Quader der Tür? */
  private doorwayOccupied(id: number): boolean {
    const bounds = this.bounds.get(id);
    if (!bounds) return true;
    const { center, halfExtents } = bounds;
    const radius =
      Math.sqrt(halfExtents.x * halfExtents.x + halfExtents.z * halfExtents.z) +
      BODY.halfWidth * Math.SQRT2 +
      DOORWAY_MARGIN;
    for (const player of this.movement.near(center.x, center.z, radius)) {
      if (bodyOverlapsBox(player.state, center, halfExtents)) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Container
  // -------------------------------------------------------------------------

  private beginContainer(target: InteractTarget): InteractStart | InteractDenied {
    if (!isContainer(target)) return DENIED_TARGET;
    // Die Dauer hängt nur an der Art, nie am Inhalt und nie daran, ob schon jemand offen hatte.
    return CONTAINER_KINDS[target.def.kind]?.size === 'small' ? OPEN_SMALL : OPEN_LARGE;
  }

  private openContainer(player: Player, target: InteractTarget): void {
    if (!isContainer(target)) return;
    let items = this.contents.get(target.id);
    if (items === undefined) {
      items = this.roll(LOOT_TABLES[target.def.table]);
      this.contents.set(target.id, items);
    }
    // Nur an den, der geöffnet hat. Alle anderen sehen nur, dass der Container offen ist.
    this.world.emit({
      event: { type: EventType.Contents, object: target.id, items: [...items] },
      to: { kind: 'player', id: player.id },
    });
  }

  /** Würfelt den Inhalt aus einer Beute-Tabelle. Eine unbekannte Tabelle ergibt einen leeren Container. */
  private roll(table: LootTable | undefined): number[] {
    const items: number[] = [];
    if (!table || table.entries.length === 0) return items;
    const random = this.world.random;
    const limit = Math.min(MAX_CONTENTS_ITEMS, this.world.limits.interact.maxContainerItems);
    const min = Math.max(0, Math.min(limit, Math.floor(table.min)));
    const max = Math.max(min, Math.min(limit, Math.floor(table.max)));
    const count = min + random.int(max - min + 1);
    let total = 0;
    for (const entry of table.entries) total += Math.max(0, entry.weight);
    if (!(total > 0)) return items;
    for (let i = 0; i < count; i++) {
      let pick = random.next() * total;
      let chosen = table.entries[table.entries.length - 1]!;
      for (const entry of table.entries) {
        pick -= Math.max(0, entry.weight);
        if (pick < 0) {
          chosen = entry;
          break;
        }
      }
      items.push(chosen.item);
    }
    return items;
  }
}

function isDoor(target: InteractTarget): target is DoorObject {
  return !isPlayerTarget(target) && target.kind === 'door';
}

function isContainer(target: InteractTarget): target is ContainerObject {
  return !isPlayerTarget(target) && target.kind === 'container';
}
