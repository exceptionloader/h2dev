/*
 * Passanten und ferne Figuren (docs/design/M5.md 6, Kapitel 10): höchstens 24 voll animierte
 * Figuren, Spieler zuerst, nach Abstand. Alle anderen sind vereinfachte Figuren als Thin
 * Instances (zwei Draw Calls für die ganze Menge). Welche Figur ein Passant ist, sagt der Client
 * nur aus dem, was ohnehin jeder sieht (Stufe und Aussehen): Ein Spieler kann in der Menge
 * untertauchen (Entwurf 10.2 Frage 2).
 */
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { Scene } from '@babylonjs/core/scene';
// Babylon 9 hängt Thin Instances nur mit diesem Import an Mesh an. Ohne ihn sind die Methoden
// stille Platzhalter, und es erscheint nichts.
import '@babylonjs/core/Meshes/thinInstanceMesh';
import { outfitColor } from './npc-model';

export { MAX_FULL_FIGURES, looksLikePedestrian, outfitColor, pickFullFigures } from './npc-model';
export type { FigureCandidate } from './npc-model';

/** Eine vereinfachte Figur in einem Frame. scale 0..1 kommt aus dem Dunst. */
export interface CrowdFigure {
  x: number;
  y: number;
  z: number;
  /** Bogenmaß, 0 blickt nach +Z. */
  yaw: number;
  look: number;
  scale: number;
}

const BODY = { width: 0.5, height: 1.45, depth: 0.3 } as const;
const HEAD = 0.26;

/** Die Menge als Thin Instances: Körper in Kleidungsfarbe, Kopf in Hautfarbe. */
export class Crowd {
  private readonly body: Mesh;
  private readonly head: Mesh;
  private capacity = 0;
  private bodyMatrices = new Float32Array(0);
  private headMatrices = new Float32Array(0);
  private colors = new Float32Array(0);
  count = 0;

  constructor(scene: Scene) {
    this.body = CreateBox('crowd-body', { size: 1 }, scene);
    const cloth = new StandardMaterial('crowd-cloth', scene);
    cloth.diffuseColor = Color3.White();
    cloth.specularColor = Color3.Black();
    this.body.material = cloth;
    this.head = CreateBox('crowd-head', { size: 1 }, scene);
    const skin = new StandardMaterial('crowd-skin', scene);
    skin.diffuseColor = new Color3(0.86, 0.7, 0.56);
    skin.specularColor = Color3.Black();
    this.head.material = skin;
    for (const mesh of [this.body, this.head]) {
      mesh.isPickable = false;
      mesh.alwaysSelectAsActiveMesh = true;
      mesh.doNotSyncBoundingInfo = true;
    }
    this.ensure(64);
  }

  private ensure(count: number): void {
    if (count <= this.capacity) return;
    const capacity = Math.max(count, this.capacity * 2);
    this.capacity = capacity;
    this.bodyMatrices = new Float32Array(capacity * 16);
    this.headMatrices = new Float32Array(capacity * 16);
    this.colors = new Float32Array(capacity * 4);
    this.body.thinInstanceSetBuffer('matrix', this.bodyMatrices, 16, false);
    this.body.thinInstanceSetBuffer('color', this.colors, 4, false);
    this.head.thinInstanceSetBuffer('matrix', this.headMatrices, 16, false);
  }

  update(figures: readonly CrowdFigure[], limit: number): void {
    const count = Math.max(0, Math.min(figures.length, Math.floor(limit)));
    this.ensure(count);
    for (let i = 0; i < count; i++) {
      const figure = figures[i]!;
      const s = Math.max(0, Math.min(1, figure.scale));
      const cos = Math.cos(figure.yaw);
      const sin = Math.sin(figure.yaw);
      writeMatrix(
        this.bodyMatrices,
        i,
        cos,
        sin,
        BODY.width * s,
        BODY.height * s,
        BODY.depth * s,
        figure.x,
        figure.y + (BODY.height / 2) * s,
        figure.z,
      );
      writeMatrix(
        this.headMatrices,
        i,
        cos,
        sin,
        HEAD * s,
        HEAD * s,
        HEAD * s,
        figure.x,
        figure.y + (BODY.height + HEAD / 2 + 0.02) * s,
        figure.z,
      );
      const [r, g, b] = outfitColor(figure.look);
      this.colors[i * 4] = r;
      this.colors[i * 4 + 1] = g;
      this.colors[i * 4 + 2] = b;
      this.colors[i * 4 + 3] = 1;
    }
    this.count = count;
    this.body.thinInstanceCount = count;
    this.head.thinInstanceCount = count;
    this.body.setEnabled(count > 0);
    this.head.setEnabled(count > 0);
    if (count > 0) {
      this.body.thinInstanceBufferUpdated('matrix');
      this.body.thinInstanceBufferUpdated('color');
      this.head.thinInstanceBufferUpdated('matrix');
    }
  }
}

/** Matrix (Zeilen wie Babylon) aus Drehung um Y, Größe und Lage. */
function writeMatrix(
  out: Float32Array,
  index: number,
  cos: number,
  sin: number,
  sx: number,
  sy: number,
  sz: number,
  x: number,
  y: number,
  z: number,
): void {
  const m = index * 16;
  out[m] = cos * sx;
  out[m + 1] = 0;
  out[m + 2] = -sin * sx;
  out[m + 3] = 0;
  out[m + 4] = 0;
  out[m + 5] = sy;
  out[m + 6] = 0;
  out[m + 7] = 0;
  out[m + 8] = sin * sz;
  out[m + 9] = 0;
  out[m + 10] = cos * sz;
  out[m + 11] = 0;
  out[m + 12] = x;
  out[m + 13] = y;
  out[m + 14] = z;
  out[m + 15] = 1;
}
