import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { Scene } from '@babylonjs/core/scene';

export interface Point {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Eigene Spur (kosmetisch, sofort) oder die eines anderen Spielers (aus dem Ereignis Shot). */
export type TracerKind = 'own' | 'other';

const TRACER_WIDTH = 0.025;
const TRACER_MS = 120;
const FLASH_MS = 60;
const FLASH_SIZE = 0.16;
const IMPACT_SIZE = 0.09;
const IMPACT_WORLD_MS = 1400;
const IMPACT_CHARACTER_MS = 500;

interface Effect {
  readonly mesh: Mesh;
  startMs: number;
  lifeMs: number;
  active: boolean;
}

function glow(scene: Scene, name: string, color: Color3): StandardMaterial {
  const material = new StandardMaterial(name, scene);
  material.disableLighting = true;
  material.emissiveColor = color;
  material.diffuseColor = Color3.Black();
  material.specularColor = Color3.Black();
  return material;
}

/** Feste Anzahl Meshes, die reihum wiederverwendet werden. Im Gefecht entsteht nichts Neues. */
class Pool {
  private readonly items: Effect[] = [];

  constructor(scene: Scene, name: string, count: number) {
    for (let i = 0; i < count; i++) {
      const mesh = CreateBox(name, { size: 1 }, scene);
      mesh.isPickable = false;
      mesh.setEnabled(false);
      this.items.push({ mesh, startMs: 0, lifeMs: 1, active: false });
    }
  }

  /** Ein freies Mesh, sonst das älteste. */
  take(nowMs: number, lifeMs: number): Effect {
    let pick = this.items[0]!;
    for (const item of this.items) {
      if (!item.active) {
        pick = item;
        break;
      }
      if (item.startMs < pick.startMs) pick = item;
    }
    pick.active = true;
    pick.startMs = nowMs;
    pick.lifeMs = lifeMs;
    pick.mesh.visibility = 1;
    pick.mesh.setEnabled(true);
    return pick;
  }

  update(nowMs: number, fade: boolean): void {
    for (const item of this.items) {
      if (!item.active) continue;
      const t = (nowMs - item.startMs) / item.lifeMs;
      if (t >= 1 || t < 0) {
        item.active = false;
        item.mesh.setEnabled(false);
      } else if (fade) {
        item.mesh.visibility = 1 - t;
      }
    }
  }

  clear(): void {
    for (const item of this.items) {
      item.active = false;
      item.mesh.setEnabled(false);
    }
  }

  get activeCount(): number {
    return this.items.filter((item) => item.active).length;
  }
}

/**
 * Platzhalter-Effekte für den Kampf: Schuss-Spuren, Mündungsfeuer und Einschläge als leuchtende
 * Quader. Alles hier ist Anzeige. Die eigene Spur entsteht sofort beim Abdrücken und behauptet
 * nichts: Ob und wo der Schuss trifft, meldet der Server mit dem Ereignis Shot.
 */
export class CombatEffects {
  private readonly tracers: Pool;
  private readonly flashes: Pool;
  private readonly impacts: Pool;
  private readonly ownMaterial: StandardMaterial;
  private readonly otherMaterial: StandardMaterial;
  private readonly flashMaterial: StandardMaterial;
  private readonly worldImpactMaterial: StandardMaterial;
  private readonly characterImpactMaterial: StandardMaterial;

  /** Zähler für die Entwickler-Anzeige und den Browser-Test. */
  readonly counts = { ownTracers: 0, otherTracers: 0, flashes: 0, impacts: 0 };

  constructor(scene: Scene) {
    this.tracers = new Pool(scene, 'tracer', 48);
    this.flashes = new Pool(scene, 'flash', 16);
    this.impacts = new Pool(scene, 'impact', 40);
    this.ownMaterial = glow(scene, 'tracer-own', new Color3(1, 0.95, 0.7));
    this.otherMaterial = glow(scene, 'tracer-other', new Color3(1, 0.62, 0.25));
    this.flashMaterial = glow(scene, 'muzzle-flash', new Color3(1, 0.85, 0.35));
    this.worldImpactMaterial = glow(scene, 'impact-world', new Color3(0.95, 0.95, 0.9));
    this.characterImpactMaterial = glow(scene, 'impact-character', new Color3(0.9, 0.12, 0.1));
  }

  tracer(from: Point, to: Point, kind: TracerKind, nowMs: number): void {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const length = Math.hypot(dx, dy, dz);
    if (!(length > 0.01) || !Number.isFinite(length)) return;
    const effect = this.tracers.take(nowMs, TRACER_MS);
    const mesh = effect.mesh;
    mesh.material = kind === 'own' ? this.ownMaterial : this.otherMaterial;
    mesh.position.set(from.x + dx / 2, from.y + dy / 2, from.z + dz / 2);
    mesh.scaling.set(TRACER_WIDTH, TRACER_WIDTH, length);
    // Babylon dreht erst um Y (Yaw 0 blickt nach +Z), dann um X (positiv neigt nach unten).
    mesh.rotation.set(-Math.asin(Math.max(-1, Math.min(1, dy / length))), Math.atan2(dx, dz), 0);
    if (kind === 'own') this.counts.ownTracers++;
    else this.counts.otherTracers++;
  }

  flash(at: Point, nowMs: number): void {
    const mesh = this.flashes.take(nowMs, FLASH_MS).mesh;
    mesh.material = this.flashMaterial;
    mesh.position.set(at.x, at.y, at.z);
    mesh.scaling.set(FLASH_SIZE, FLASH_SIZE, FLASH_SIZE);
    mesh.rotation.set(0.6, 0.8, 0);
    this.counts.flashes++;
  }

  impact(at: Point, character: boolean, nowMs: number): void {
    const effect = this.impacts.take(nowMs, character ? IMPACT_CHARACTER_MS : IMPACT_WORLD_MS);
    const mesh = effect.mesh;
    mesh.material = character ? this.characterImpactMaterial : this.worldImpactMaterial;
    mesh.position.set(at.x, at.y, at.z);
    mesh.scaling.set(IMPACT_SIZE, IMPACT_SIZE, IMPACT_SIZE);
    this.counts.impacts++;
  }

  /** Einmal pro Frame: abgelaufene Effekte ausblenden. */
  update(nowMs: number): void {
    this.tracers.update(nowMs, true);
    this.flashes.update(nowMs, false);
    this.impacts.update(nowMs, true);
  }

  /** Neue Verbindung: nichts aus der alten Welt stehen lassen. */
  clear(): void {
    this.tracers.clear();
    this.flashes.clear();
    this.impacts.clear();
  }

  get activeTracers(): number {
    return this.tracers.activeCount;
  }
}
