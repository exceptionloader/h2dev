/**
 * Bots für den Crime-Loop (docs/design/M4.md 8.3): ein Räuber, der ein Delikt-Ziel aufbricht,
 * Beute nimmt und extrahiert oder ablegt, und ein Polizist, der Taschen sicherstellt und
 * Ergebene festnimmt. Wie die Bots aus M3 wissen sie nur, was ein Client weiß: öffentliche
 * Level-Daten (NavGrid) und den Stand aus den Nachrichten des Servers (FogClient). Sie lesen nie
 * den Server und halten sich an das Protokoll (eine Eingabe pro Tick, nur übertragene Ziele).
 *
 * Abnahme (loop), Chaos (economy-chaos, crash) und Last (load) benutzen dieselben Bots. Das
 * Verhalten hängt nur am Startwert, nicht an der Uhr.
 */
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  BAG_STATE_REACHABLE,
  Button,
  CrimeTargetPhase,
  CrimeTargetType,
  ExtractPhase,
  ObjectKind,
  ObjectState,
  PlayerStatus,
  dequantizeMarker,
  dequantizePos,
  isPoliceOutfit,
  unpackCrimeTargetState,
  unpackLook,
  type ActionResultMessage,
  type KnownPoint,
} from '@heatrush/protocol';
import type { NavGrid } from './bots';
import type { FogClient, InputFields } from './fog';
import { seededRandom } from './fog-attacks';

const UNITS_PER_RADIAN = 32768 / Math.PI;

function yawTo(dx: number, dz: number): number {
  return Math.round(Math.atan2(dx, dz) * UNITS_PER_RADIAN) & 0xffff;
}

/** Ein Punkt am Boden (Meter). */
export interface Spot {
  x: number;
  z: number;
}

interface Step extends Spot {
  /** Knoten im Wegenetz, -1 für den frei gesetzten letzten Punkt. */
  node: number;
}

/**
 * Läuft zu einem Punkt: über das Wegenetz (mit Türen), zuletzt gerade auf den Punkt. Ohne
 * Wegenetz geradeaus (offene Testflächen). Kommt die Figur nicht voran, sucht der Walker einen
 * neuen Weg, nach drei Versuchen gibt er auf.
 */
export class Walker {
  private steps: Step[] = [];
  private at = 0;
  private goal: (Spot & { tolerance: number }) | null = null;
  private checkX = 0;
  private checkZ = 0;
  private frames = 0;
  private retries = 0;
  private door: { id: number; timer: number; tries: number } | null = null;

  constructor(private readonly nav: NavGrid | null) {}

  get target(): Spot | null {
    return this.goal;
  }

  /** Neues Ziel. Liefert false, wenn das Wegenetz keinen Weg kennt. */
  go(client: FogClient, x: number, z: number, tolerance = 0.3): boolean {
    this.goal = { x, z, tolerance };
    this.retries = 0;
    return this.plan(client);
  }

  stop(): void {
    this.goal = null;
    this.steps = [];
    this.door = null;
  }

  private plan(client: FogClient): boolean {
    const goal = this.goal;
    if (!goal) return false;
    const position = client.self.state;
    this.at = 0;
    this.door = null;
    this.checkX = position.x;
    this.checkZ = position.z;
    const last: Step = { x: goal.x, z: goal.z, node: -1 };
    if (!this.nav) {
      this.steps = [last];
      return true;
    }
    const from = this.nav.nearestFree(position.x, position.z, 3);
    const to = this.nav.nearestFree(goal.x, goal.z, 3);
    const path = from >= 0 && to >= 0 ? this.nav.path(from, to) : null;
    if (!path) {
      this.steps = [last];
      return false;
    }
    this.steps = [
      ...path.map((node) => ({ x: this.nav!.nodeX(node), z: this.nav!.nodeZ(node), node })),
      last,
    ];
    return true;
  }

  /**
   * Eingabe für diesen Tick. 'arrived': am Ziel (die Figur steht). 'stuck': kein Weg mehr.
   */
  step(client: FogClient): InputFields | 'arrived' | 'stuck' {
    const goal = this.goal;
    if (!goal) return 'arrived';
    const position = client.self.state;
    const frame = this.frames++;
    if (Math.hypot(goal.x - position.x, goal.z - position.z) <= goal.tolerance) {
      this.stop();
      return 'arrived';
    }
    if (frame % 60 === 59) {
      const moved = Math.hypot(position.x - this.checkX, position.z - this.checkZ);
      this.checkX = position.x;
      this.checkZ = position.z;
      if (moved < 0.5 && !this.door) {
        if (++this.retries > 3) {
          this.stop();
          return 'stuck';
        }
        this.plan(client);
        return { buttons: Button.Jump };
      }
    }
    let step = this.steps[this.at];
    while (step && step.node >= 0 && Math.hypot(step.x - position.x, step.z - position.z) < 0.45) {
      step = this.steps[++this.at];
    }
    if (!step) step = { x: goal.x, z: goal.z, node: -1 };
    const dx = step.x - position.x;
    const dz = step.z - position.z;
    const yaw = yawTo(dx, dz);
    const doorId = step.node >= 0 && this.nav ? this.nav.doorOf(step.node) : 0;
    if (doorId !== 0) {
      const record = client.objects.get(doorId);
      const use = this.door;
      if (record?.state === ObjectState.Closed || (use && use.id === doorId && use.timer >= 0)) {
        const opening = this.openDoor(client, doorId, yaw);
        if (opening) return opening;
      }
    }
    // Die letzten Meter langsam: Die Figur soll auf dem Punkt stehen, nicht darüber hinaus.
    const distance = Math.hypot(goal.x - position.x, goal.z - position.z);
    const near = step.node < 0 && distance < 1.5;
    return {
      yaw,
      moveZ: near ? Math.max(30, Math.round(127 * (distance / 1.5))) : 127,
      buttons: near ? 0 : Button.Sprint,
    };
  }

  private openDoor(client: FogClient, doorId: number, yaw: number): InputFields | null {
    const record = client.objects.get(doorId);
    let use = this.door;
    if (!use || use.id !== doorId) {
      use = { id: doorId, timer: 0, tries: 0 };
      this.door = use;
    }
    if (record?.state === ObjectState.Open) {
      this.door = null;
      return null;
    }
    use.timer++;
    // Erst ohne Taste (neue Flanke), dann halten. Antwortet der Server nicht, später noch einmal.
    if (use.timer === 1) return { yaw };
    if (use.timer <= 6) return { yaw, buttons: Button.Interact, target: doorId };
    if (use.timer < 24) return { yaw, moveZ: use.tries > 0 ? 60 : 0 };
    use.timer = 0;
    if (++use.tries > 3) this.door = null;
    return { yaw };
  }
}

/** Ein Delikt-Ziel, wie der Client es aus seinem ObjectRecord kennt. */
export interface KnownTarget extends Spot {
  id: number;
  y: number;
  type: number;
  phase: CrimeTargetPhase;
  alarm: boolean;
  /** Blickrichtung der Front (Protokoll-Yaw, uint16). */
  yaw: number;
}

/** Alle Delikt-Ziele, die der Client kennt. */
export function knownTargets(client: FogClient): KnownTarget[] {
  const out: KnownTarget[] = [];
  for (const record of client.objects.values()) {
    if (record.kind !== ObjectKind.CrimeTarget) continue;
    const state = unpackCrimeTargetState(record.state);
    out.push({
      id: record.id,
      x: dequantizePos(record.x),
      y: dequantizePos(record.y),
      z: dequantizePos(record.z),
      type: record.targetType,
      phase: state.phase,
      alarm: state.alarm,
      yaw: (record.yaw << 8) & 0xffff,
    });
  }
  return out;
}

/** Standplatz vor der Front eines Ziels: 1 m in Blickrichtung (Kasse von Norden, Automat davor). */
export function standSpot(target: KnownTarget, distance = 1): Spot {
  const angle = (target.yaw / 65536) * 2 * Math.PI;
  return { x: target.x + Math.sin(angle) * distance, z: target.z + Math.cos(angle) * distance };
}

/** Mitte eines bekannten Extraction-Punkts in Metern. */
export function pointSpot(point: KnownPoint): Spot {
  return { x: dequantizeMarker(point.x), z: dequantizeMarker(point.z) };
}

/** Antwort auf eine Aktion mit dieser requestId, falls schon da. */
function resultOf(client: FogClient, requestId: number): ActionResultMessage | undefined {
  const results = client.actionResults;
  for (let index = results.length - 1; index >= 0 && index >= results.length - 64; index--) {
    const result = results[index]!;
    if (result.requestId === requestId) return result;
  }
  return undefined;
}

export type CrimeBotPhase =
  'idle' | 'walk' | 'break' | 'take' | 'decide' | 'toPoint' | 'extract' | 'surrender' | 'out';

export interface CrimeBotOptions {
  seed: number;
  /** Wegenetz des Levels. null: geradeaus laufen (offene Flächen). */
  nav?: NavGrid | null;
  /** Wahrscheinlichkeit, nach dem Nehmen zu extrahieren statt abzulegen. Standard 1. */
  extractChance?: number;
  /** Höchstens so viele Stücke pro Delikt. Standard: alle. */
  maxTake?: number;
  /** Nur diese Ziele (IDs). Standard: jedes bekannte Kassen-Ziel. */
  targets?: readonly number[];
  /** So weit läuft der Bot höchstens zu einem Ziel (Meter). Standard 400. */
  reach?: number;
  /** Wahrscheinlichkeit, sich mit Beute vor einem nahen Polizisten zu ergeben. Standard 0. */
  surrenderChance?: number;
  /** Chaos: jedes Take doppelt senden (dieselbe requestId). Standard aus. */
  duplicateActions?: boolean;
  /** Nach der Extraction wieder einsteigen. Standard an. */
  reenter?: boolean;
}

/**
 * Ehrlicher Räuber: nächstes bereites Ziel, aufbrechen (Interact halten), Stück für Stück
 * nehmen, dann zum nächsten bekannten aktiven Punkt und extrahieren oder die Beute ablegen.
 * Nach der Extraction wartet er die Frist ab und steigt wieder ein.
 */
export class CrimeBot {
  readonly stats = {
    breaks: 0,
    opened: 0,
    takes: 0,
    extracts: 0,
    extracted: 0,
    drops: 0,
    respawns: 0,
    surrenders: 0,
  };
  phase: CrimeBotPhase = 'idle';
  /** Das gewählte Ziel. */
  target: KnownTarget | null = null;
  /** Der gewählte Extraction-Punkt. */
  point: KnownPoint | null = null;
  private readonly random: () => number;
  private readonly walker: Walker;
  private readonly options: Required<Omit<CrimeBotOptions, 'targets' | 'nav' | 'maxTake'>> & {
    targets: readonly number[] | null;
    maxTake: number;
  };
  private frames = 0;
  private timer = 0;
  private request = 0;
  private requestKind: ActionKind | null = null;
  private contentsBefore: readonly number[] | undefined;
  private taken = 0;
  private takeSlot = -1;
  private carriedBefore = 0;
  private readonly blocked = new Map<number, number>();
  private wasExtracted = false;
  private surrenderDecided = false;
  /** Punkte, an denen der Walker nicht weiterkam (Dach, versperrt): nicht noch einmal. */
  private readonly avoid = new Set<number>();

  constructor(options: CrimeBotOptions) {
    this.random = seededRandom(options.seed);
    this.walker = new Walker(options.nav ?? null);
    this.options = {
      seed: options.seed,
      extractChance: options.extractChance ?? 1,
      maxTake: options.maxTake ?? 12,
      targets: options.targets ?? null,
      reach: options.reach ?? 400,
      surrenderChance: options.surrenderChance ?? 0,
      duplicateActions: options.duplicateActions ?? false,
      reenter: options.reenter ?? true,
    };
  }

  think(client: FogClient): InputFields {
    if (!client.welcome || client.tick === 0) return {};
    const frame = this.frames++;
    const self = client.self;
    if (self.status === PlayerStatus.Extracted) {
      if (!this.wasExtracted) this.stats.extracted++;
      this.wasExtracted = true;
      this.reset('out');
      if (this.options.reenter && self.statusTicks === 0 && frame % 30 === 0) {
        client.action({ kind: ActionKind.Respawn });
        this.stats.respawns++;
      }
      return {};
    }
    this.wasExtracted = false;
    if (self.status === PlayerStatus.Dead) {
      this.reset('out');
      if (self.statusTicks === 0 && frame % 30 === 0) {
        client.action({ kind: ActionKind.Respawn });
        this.stats.respawns++;
      }
      return {};
    }
    if (self.status === PlayerStatus.Surrendering || self.status === PlayerStatus.Surrendered) {
      return { buttons: Button.Surrender };
    }
    if (self.status !== PlayerStatus.Alive) {
      this.reset('out');
      return {};
    }
    if (this.phase === 'out') this.reset('idle');
    // Eine laufende oder gebuchte Extraction: stehen bleiben, nichts tun.
    if (self.extract.phase !== ExtractPhase.None) {
      this.phase = 'extract';
      return {};
    }
    if (self.carry.items > 0 && this.surrender(client)) {
      return { buttons: Button.Surrender };
    }

    switch (this.phase) {
      case 'idle':
        return this.choose(client);
      case 'walk':
        return this.walk(client);
      case 'break':
        return this.breaking(client);
      case 'take':
        return this.take(client);
      case 'decide':
        return this.decide(client);
      case 'toPoint':
        return this.toPoint(client);
      case 'extract':
        // Die Extraction lief nicht an oder brach ab (Zone verlassen, Betäubung).
        return this.afterExtract(client);
      default:
        return {};
    }
  }

  private reset(phase: CrimeBotPhase): void {
    this.phase = phase;
    this.walker.stop();
    this.target = null;
    this.point = null;
    this.timer = 0;
    this.requestKind = null;
    this.surrenderDecided = false;
  }

  /** Ergibt sich, wenn ein Polizist in Sicht und nah ist (einmal pro Begegnung gewürfelt). */
  private surrender(client: FogClient): boolean {
    if (this.options.surrenderChance <= 0) return false;
    const feet = client.position();
    let near = false;
    for (const state of client.entities.values()) {
      if (state.status !== PlayerStatus.Alive) continue;
      if (!isPoliceOutfit(unpackLook(state.look).outfit)) continue;
      const distance = Math.hypot(dequantizePos(state.x) - feet.x, dequantizePos(state.z) - feet.z);
      if (distance < 15) near = true;
    }
    if (!near) return false;
    if (!this.surrenderDecided) {
      this.surrenderDecided = true;
      if (this.random() < this.options.surrenderChance) {
        this.stats.surrenders++;
        this.phase = 'surrender';
        this.walker.stop();
      }
    }
    return this.phase === 'surrender';
  }

  private choose(client: FogClient): InputFields {
    if (client.self.carry.items > 0) {
      this.phase = 'decide';
      return {};
    }
    const feet = client.position();
    const tick = client.tick;
    let best: KnownTarget | null = null;
    let bestDistance = this.options.reach;
    for (const target of knownTargets(client)) {
      if (this.options.targets && !this.options.targets.includes(target.id)) continue;
      if (target.type === CrimeTargetType.Atm && client.self.charges === 0) continue;
      if (target.phase === CrimeTargetPhase.Breaking || target.phase === CrimeTargetPhase.Empty) {
        continue;
      }
      if ((this.blocked.get(target.id) ?? 0) > tick) continue;
      const spot = standSpot(target);
      const distance = Math.hypot(spot.x - feet.x, spot.z - feet.z);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = target;
      }
    }
    if (!best) return {};
    this.target = best;
    const spot = standSpot(best);
    this.walker.go(client, spot.x, spot.z, 0.35);
    this.phase = 'walk';
    return {};
  }

  private block(id: number, ticks: number, client: FogClient): void {
    this.blocked.set(id, client.tick + ticks);
    this.reset('idle');
  }

  private walk(client: FogClient): InputFields {
    const target = this.target!;
    const step = this.walker.step(client);
    if (step === 'stuck') {
      this.block(target.id, 300, client);
      return {};
    }
    if (step !== 'arrived') return step;
    this.phase = 'break';
    this.timer = 0;
    this.contentsBefore = client.contents.get(target.id);
    return this.face(client);
  }

  private face(client: FogClient): InputFields {
    const target = this.target;
    if (!target) return {};
    const feet = client.position();
    return { yaw: yawTo(target.x - feet.x, target.z - feet.z) };
  }

  private breaking(client: FogClient): InputFields {
    const target = this.target!;
    const contents = client.contents.get(target.id);
    if (contents !== undefined && contents !== this.contentsBefore) {
      // Inhalt ist da: aufgebrochen (oder ein offenes Ziel angewählt).
      this.stats.opened++;
      this.phase = 'take';
      this.taken = 0;
      this.timer = 0;
      return this.face(client);
    }
    const frame = this.timer++;
    if (frame === 0) return this.face(client);
    if (frame === 1) this.stats.breaks++;
    // Die längste Aufbruchzeit (Geldautomat 600 Ticks) und die Buchung, dann aufgeben.
    if (frame > 900) {
      this.block(target.id, 600, client);
      return {};
    }
    const current = knownTargets(client).find((entry) => entry.id === target.id);
    // Ein anderer bricht schon auf: später wiederkommen.
    if (frame > 30 && current?.phase === CrimeTargetPhase.Breaking && client.self.activity === 0) {
      this.block(target.id, 200, client);
      return {};
    }
    if (current?.phase === CrimeTargetPhase.Empty) {
      this.block(target.id, 600, client);
      return {};
    }
    return { ...this.face(client), buttons: Button.Interact, target: target.id };
  }

  private take(client: FogClient): InputFields {
    const target = this.target!;
    const contents = client.contents.get(target.id) ?? [];
    const self = client.self;
    if (this.requestKind === ActionKind.Take) {
      const result = resultOf(client, this.request);
      this.timer++;
      if (result && result.code !== ACTION_OK) {
        this.requestKind = null;
        if (result.code === ActionError.Busy || result.code === ActionError.Unavailable) {
          this.timer = -20;
          return this.face(client);
        }
        this.phase = 'decide';
        return this.face(client);
      }
      const slotTaken = contents[this.takeSlot] === 0;
      if (self.carry.items > this.carriedBefore || slotTaken || this.timer > 200) {
        this.requestKind = null;
        if (self.carry.items > this.carriedBefore) {
          this.taken++;
          this.stats.takes++;
        }
        this.timer = 0;
      }
      return this.face(client);
    }
    if (this.timer < 0) {
      this.timer++;
      return this.face(client);
    }
    const slot = contents.findIndex((item) => item !== 0);
    if (slot < 0 || this.taken >= this.options.maxTake || self.carry.items >= 12) {
      this.phase = self.carry.items > 0 ? 'decide' : 'idle';
      if (self.carry.items === 0) this.block(target.id, 300, client);
      return this.face(client);
    }
    this.takeSlot = slot;
    this.carriedBefore = self.carry.items;
    this.request = client.action({ kind: ActionKind.Take, a: target.id, b: slot });
    if (this.options.duplicateActions) {
      client.action({ kind: ActionKind.Take, a: target.id, b: slot, requestId: this.request });
    }
    this.requestKind = ActionKind.Take;
    this.timer = 0;
    return this.face(client);
  }

  private decide(client: FogClient): InputFields {
    const self = client.self;
    // Ablegen: einmal pro 150 Ticks (TooEarly), dann neu versuchen. Die Antwort zuerst lesen,
    // denn nach dem Ablegen ist die Beute schon weg.
    if (this.requestKind === ActionKind.DropLoot) {
      const result = resultOf(client, this.request);
      if (!result) return {};
      this.requestKind = null;
      if (result.code === ACTION_OK) {
        this.stats.drops++;
        this.reset('idle');
        return {};
      }
      this.timer = 30;
      return {};
    }
    if (self.carry.items === 0) {
      this.reset('idle');
      return {};
    }
    const points = self.extract.points;
    if (points.length > 0 && this.random() < this.options.extractChance) {
      const feet = client.position();
      let best: KnownPoint | null = null;
      let bestDistance = Infinity;
      for (const point of points) {
        if (this.avoid.has(point.id)) continue;
        const spot = pointSpot(point);
        const distance = Math.hypot(spot.x - feet.x, spot.z - feet.z);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = point;
        }
      }
      if (best) {
        this.point = best;
        const spot = pointSpot(best);
        this.walker.go(client, spot.x, spot.z, Math.max(0.5, best.radius - 1.5));
        this.phase = 'toPoint';
        return {};
      }
    }
    if (this.timer > 0) {
      this.timer--;
      return {};
    }
    this.request = client.action({ kind: ActionKind.DropLoot });
    this.requestKind = ActionKind.DropLoot;
    return {};
  }

  private toPoint(client: FogClient): InputFields {
    const point = this.point!;
    const step = this.walker.step(client);
    if (step === 'stuck') {
      this.avoid.add(point.id);
      this.point = null;
      this.phase = 'decide';
      return {};
    }
    if (step !== 'arrived') return step;
    this.request = client.action({ kind: ActionKind.Extract, a: point.id });
    this.requestKind = ActionKind.Extract;
    this.stats.extracts++;
    this.phase = 'extract';
    this.timer = 0;
    return {};
  }

  private afterExtract(client: FogClient): InputFields {
    this.timer++;
    if (this.requestKind === ActionKind.Extract) {
      const result = resultOf(client, this.request);
      if (!result) return this.timer > 60 ? this.giveUpExtract() : {};
      this.requestKind = null;
      if (result.code !== ACTION_OK) return this.giveUpExtract();
      return {};
    }
    // Angenommen, aber kein Lauf (mehr): neu entscheiden.
    if (this.timer > 45) return this.giveUpExtract();
    return {};
  }

  private giveUpExtract(): InputFields {
    this.requestKind = null;
    this.point = null;
    this.phase = 'decide';
    // Nicht sofort wieder extrahieren wollen: dieselbe Würfelentscheidung führte hierher.
    this.timer = 45;
    return {};
  }
}

export interface CopBotOptions {
  seed: number;
  nav?: NavGrid | null;
  /** Taschen sicherstellen. Standard an. */
  seize?: boolean;
  /** Ergebene und Betäubte festnehmen. Standard an. */
  cuff?: boolean;
  /** So weit läuft der Polizist zu einer Tasche oder einem Verdächtigen (Meter). Standard 60. */
  reach?: number;
  /** Ohne Aufgabe hierhin zurück. */
  home?: Spot;
}

/**
 * Ehrlicher Polizist: Ergebene oder Betäubte in Reichweite festnehmen (Handschellen), sonst
 * erreichbare Taschen sicherstellen (Bit 0 im ObjectRecord), sonst zum Heimatpunkt.
 */
export class CopBot {
  readonly stats = { cuffs: 0, seizes: 0, respawns: 0 };
  private readonly walker: Walker;
  private readonly options: Required<Omit<CopBotOptions, 'home' | 'nav'>> & { home: Spot | null };
  private frames = 0;
  private task: { kind: 'cuff' | 'seize'; id: number; timer: number; holding: boolean } | null =
    null;
  private readonly ignored = new Map<number, number>();

  constructor(options: CopBotOptions) {
    this.walker = new Walker(options.nav ?? null);
    this.options = {
      seed: options.seed,
      seize: options.seize ?? true,
      cuff: options.cuff ?? true,
      reach: options.reach ?? 60,
      home: options.home ?? null,
    };
  }

  think(client: FogClient): InputFields {
    if (!client.welcome || client.tick === 0) return {};
    const frame = this.frames++;
    const self = client.self;
    if (self.status === PlayerStatus.Dead || self.status === PlayerStatus.Jailed) {
      this.task = null;
      this.walker.stop();
      if (self.status === PlayerStatus.Dead && self.statusTicks === 0 && frame % 30 === 0) {
        client.action({ kind: ActionKind.Respawn });
        this.stats.respawns++;
      }
      return {};
    }
    if (self.status !== PlayerStatus.Alive) return {};
    if (!this.task || frame % 30 === 0) this.pick(client);
    const task = this.task;
    if (!task) return this.goHome(client);
    const goal = this.where(client, task);
    if (!goal) {
      this.task = null;
      return {};
    }
    const feet = client.position();
    const distance = Math.hypot(goal.x - feet.x, goal.z - feet.z);
    const yaw = yawTo(goal.x - feet.x, goal.z - feet.z);
    if (distance > 1.3) {
      task.holding = false;
      const target = this.walker.target;
      if (!target || Math.hypot(target.x - goal.x, target.z - goal.z) > 1) {
        this.walker.go(client, goal.x, goal.z, 1.1);
      }
      const step = this.walker.step(client);
      if (step === 'stuck') {
        this.ignored.set(task.id, client.tick + 300);
        this.task = null;
        return {};
      }
      return step === 'arrived' ? { yaw } : step;
    }
    this.walker.stop();
    task.timer++;
    if (task.timer > 200) {
      this.ignored.set(task.id, client.tick + 300);
      this.task = null;
      return { yaw };
    }
    // Neue Tastenflanke, dann halten.
    if (!task.holding) {
      task.holding = true;
      return { yaw };
    }
    if (task.timer === 2) {
      if (task.kind === 'cuff') this.stats.cuffs++;
      else this.stats.seizes++;
    }
    return { yaw, buttons: Button.Interact, target: task.id };
  }

  private goHome(client: FogClient): InputFields {
    const home = this.options.home;
    if (!home) return {};
    const feet = client.position();
    if (Math.hypot(home.x - feet.x, home.z - feet.z) < 2) return {};
    if (!this.walker.target) this.walker.go(client, home.x, home.z, 1.5);
    const step = this.walker.step(client);
    return typeof step === 'string' ? {} : step;
  }

  private where(client: FogClient, task: { kind: 'cuff' | 'seize'; id: number }): Spot | null {
    if (task.kind === 'seize') {
      const record = client.objects.get(task.id);
      if (record?.kind !== ObjectKind.Bag || (record.state & BAG_STATE_REACHABLE) === 0) {
        return null;
      }
      return { x: dequantizePos(record.x), z: dequantizePos(record.z) };
    }
    const state = client.entities.get(task.id);
    if (!state) return null;
    if (state.status !== PlayerStatus.Surrendered && state.status !== PlayerStatus.Stunned) {
      return null;
    }
    return { x: dequantizePos(state.x), z: dequantizePos(state.z) };
  }

  private pick(client: FogClient): void {
    const feet = client.position();
    const tick = client.tick;
    let best: { kind: 'cuff' | 'seize'; id: number } | null = null;
    let bestDistance = this.options.reach;
    if (this.options.cuff) {
      for (const [handle, state] of client.entities) {
        if (state.status !== PlayerStatus.Surrendered && state.status !== PlayerStatus.Stunned) {
          continue;
        }
        if (isPoliceOutfit(unpackLook(state.look).outfit)) continue;
        if ((this.ignored.get(handle) ?? 0) > tick) continue;
        const distance = Math.hypot(
          dequantizePos(state.x) - feet.x,
          dequantizePos(state.z) - feet.z,
        );
        // Festnehmen geht vor: Abstand halbiert.
        if (distance / 2 < bestDistance) {
          bestDistance = distance / 2;
          best = { kind: 'cuff', id: handle };
        }
      }
    }
    if (this.options.seize) {
      for (const record of client.objects.values()) {
        if (record.kind !== ObjectKind.Bag || (record.state & BAG_STATE_REACHABLE) === 0) continue;
        if ((this.ignored.get(record.id) ?? 0) > tick) continue;
        const distance = Math.hypot(
          dequantizePos(record.x) - feet.x,
          dequantizePos(record.z) - feet.z,
        );
        if (distance < bestDistance) {
          bestDistance = distance;
          best = { kind: 'seize', id: record.id };
        }
      }
    }
    if (!best) {
      this.task = null;
      return;
    }
    if (this.task && this.task.kind === best.kind && this.task.id === best.id) return;
    this.task = { ...best, timer: 0, holding: false };
    this.walker.stop();
  }
}
