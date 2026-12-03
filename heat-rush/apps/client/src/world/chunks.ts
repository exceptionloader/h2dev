/*
 * Darstellung der Stadt in Bezirken (docs/design/M5.md 6): pro Bezirk drei Stufen, voll bis
 * 256 m, Gebäudehüllen bis 700 m, dahinter eine Silhouette. Das Qualitätsprofil verkürzt die
 * Reichweiten (lodScale). Quader gleicher Farbe sind Thin Instances eines Würfels: ein Draw Call
 * pro Material und Kachel. Die Dateien kommen vom eigenen Ursprung (relative URL, feste Größe).
 */
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import type { Scene } from '@babylonjs/core/scene';
// Babylon 9 hängt Thin Instances nur mit diesem Import an Mesh an. Ohne ihn sind die Methoden
// stille Platzhalter, und es erscheint nichts.
import '@babylonjs/core/Meshes/thinInstanceMesh';
import type { DistrictDef } from '@heatrush/content';
import {
  MAP_MATERIALS,
  RENDER_LODS,
  RENDER_LOD_RANGES,
  decodeRenderChunk,
  type ChunkRef,
  type RenderChunk,
} from './portsolano';
import { assetPath, fetchAsset, type FetchLike } from './tiles';

/** Nach einem Fehlschlag frühestens so spät erneut versuchen (kein Dauerfeuer auf den Server). */
const RETRY_MS = 5000;
/** Materialien, die nachts leuchten (Neon) und im Dunst nicht grau werden sollen. */
const GLOWING = new Set(['neonPink', 'neonCyan', 'neonGreen']);

/** Kürzester Abstand eines Punkts (waagerecht) zur Fläche eines Bezirks. */
export function districtDistance(district: DistrictDef, x: number, z: number): number {
  let best = Infinity;
  for (const zone of district.area) {
    const dx = Math.max(0, Math.abs(x - zone.center[0]) - zone.halfExtents[0]);
    const dz = Math.max(0, Math.abs(z - zone.center[2]) - zone.halfExtents[2]);
    best = Math.min(best, Math.hypot(dx, dz));
  }
  return best;
}

/** Gewünschte Stufe eines Bezirks nach Abstand: 0 voll, 1 Hüllen, 2 Silhouette. */
export function wantedLod(distance: number, lodScale: number): number {
  const scale = Number.isFinite(lodScale) && lodScale > 0 ? lodScale : 1;
  for (let lod = 0; lod < RENDER_LOD_RANGES.length; lod++) {
    if (distance <= (RENDER_LOD_RANGES[lod] ?? 0) * scale) return lod;
  }
  return RENDER_LODS - 1;
}

/** Thin-Instance-Matrizen einer Gruppe (Würfel mit Kante 1 auf Mitte, Größe und Drehung). */
export function groupMatrices(data: Float32Array, rotated: boolean): Float32Array {
  const stride = rotated ? 10 : 6;
  const count = Math.floor(data.length / stride);
  const out = new Float32Array(count * 16);
  const matrix = new Matrix();
  const scale = new Vector3();
  const position = new Vector3();
  const rotation = new Quaternion();
  for (let i = 0; i < count; i++) {
    const o = i * stride;
    position.set(data[o]!, data[o + 1]!, data[o + 2]!);
    scale.set(data[o + 3]! * 2, data[o + 4]! * 2, data[o + 5]! * 2);
    if (rotated) rotation.set(data[o + 6]!, data[o + 7]!, data[o + 8]!, data[o + 9]!);
    else rotation.set(0, 0, 0, 1);
    Matrix.ComposeToRef(scale, rotation, position, matrix);
    matrix.copyToArray(out, i * 16);
  }
  return out;
}

interface LoadedChunk {
  root: TransformNode;
  meshes: Mesh[];
  triangles: number;
}

interface DistrictView {
  def: DistrictDef;
  refs: (ChunkRef | undefined)[];
  loaded: (LoadedChunk | undefined)[];
  loading: Set<number>;
  failedAt: number[];
  shown: number;
}

/**
 * Bezirke der Stadt mit Stufen. update() einmal pro Frame mit der Kamera: holt die gewünschte
 * Stufe, zeigt bis dahin die beste schon geladene und blendet die anderen aus.
 */
export class CityChunks {
  private readonly materials: StandardMaterial[] = [];
  private readonly districts: DistrictView[] = [];
  private readonly root: TransformNode;
  failures = 0;

  constructor(
    private readonly scene: Scene,
    private readonly levelId: number,
    districts: readonly DistrictDef[],
    chunks: readonly ChunkRef[],
    private readonly fetcher: FetchLike = (url) => fetch(url, { credentials: 'same-origin' }),
  ) {
    this.root = new TransformNode('city', scene);
    for (const def of districts) {
      const refs: (ChunkRef | undefined)[] = [];
      for (let lod = 0; lod < RENDER_LODS; lod++) {
        refs.push(chunks.find((ref) => ref.district === def.id && ref.lod === lod));
      }
      this.districts.push({
        def,
        refs,
        loaded: new Array<LoadedChunk | undefined>(RENDER_LODS).fill(undefined),
        loading: new Set(),
        failedAt: new Array<number>(RENDER_LODS).fill(-Infinity),
        shown: -1,
      });
    }
  }

  /** Zählwerk: Bezirke mit sichtbarer Stufe und deren Dreiecke. */
  get stats(): { shown: number; triangles: number; loaded: number } {
    let shown = 0;
    let triangles = 0;
    let loaded = 0;
    for (const district of this.districts) {
      for (const chunk of district.loaded) if (chunk) loaded++;
      const chunk = district.shown >= 0 ? district.loaded[district.shown] : undefined;
      if (chunk) {
        shown++;
        triangles += chunk.triangles;
      }
    }
    return { shown, triangles, loaded };
  }

  /** Ist die volle Stufe des Bezirks unter diesem Punkt geladen (Ladezeit bis „spielbar“)? */
  readyAt(x: number, z: number): boolean {
    for (const district of this.districts) {
      if (districtDistance(district.def, x, z) > 0) continue;
      return district.loaded.some((chunk) => chunk !== undefined);
    }
    return true;
  }

  update(x: number, z: number, lodScale: number, nowMs: number): void {
    for (const district of this.districts) {
      const want = wantedLod(districtDistance(district.def, x, z), lodScale);
      if (!district.loaded[want]) this.load(district, want, nowMs);
      // Bis die gewünschte Stufe da ist: die nächstbessere geladene, sonst die nächstgröbere.
      let show = -1;
      for (let step = 0; step < RENDER_LODS && show < 0; step++) {
        for (const lod of [want - step, want + step]) {
          if (lod >= 0 && lod < RENDER_LODS && district.loaded[lod]) {
            show = lod;
            break;
          }
        }
      }
      if (show === district.shown) continue;
      for (let lod = 0; lod < RENDER_LODS; lod++) {
        district.loaded[lod]?.root.setEnabled(lod === show);
      }
      district.shown = show;
    }
  }

  private load(district: DistrictView, lod: number, nowMs: number): void {
    const ref = district.refs[lod];
    if (!ref || district.loading.has(lod)) return;
    if (nowMs - (district.failedAt[lod] ?? -Infinity) < RETRY_MS) return;
    district.loading.add(lod);
    let url: string;
    try {
      url = assetPath('chunks', this.levelId, ref.file);
    } catch {
      district.loading.delete(lod);
      district.failedAt[lod] = nowMs;
      this.failures++;
      return;
    }
    fetchAsset(this.fetcher, url, ref.bytes)
      .then((bytes) => {
        const chunk = decodeRenderChunk(bytes);
        if (chunk.district !== district.def.id || chunk.lod !== lod) {
          throw new Error(`${ref.file}: falscher Bezirk oder falsche Stufe`);
        }
        district.loaded[lod] = this.build(chunk, `${ref.chunk}.${lod}`);
        district.loaded[lod].root.setEnabled(false);
        district.shown = -2; // beim nächsten update neu wählen
      })
      .catch(() => {
        district.failedAt[lod] = performance.now();
        this.failures++;
      })
      .finally(() => district.loading.delete(lod));
  }

  private material(index: number): StandardMaterial {
    const existing = this.materials[index];
    if (existing) return existing;
    const def = MAP_MATERIALS[index] ?? { name: 'unknown', color: '#808080' };
    const material = new StandardMaterial(`map-${def.name}`, this.scene);
    const color = Color3.FromHexString(def.color);
    material.diffuseColor = color;
    material.specularColor = Color3.Black();
    if (GLOWING.has(def.name)) material.emissiveColor = color.scale(0.8);
    if (def.name === 'water') material.alpha = 0.85;
    material.freeze();
    this.materials[index] = material;
    return material;
  }

  private build(chunk: RenderChunk, name: string): LoadedChunk {
    const root = new TransformNode(`chunk-${name}`, this.scene);
    root.parent = this.root;
    const meshes: Mesh[] = [];
    let triangles = 0;
    for (const group of chunk.groups) {
      const mesh = CreateBox(
        `${name}-${group.material}${group.rotated ? 'r' : ''}`,
        { size: 1 },
        this.scene,
      );
      mesh.parent = root;
      mesh.material = this.material(group.material);
      mesh.isPickable = false;
      const matrices = groupMatrices(group.data, group.rotated);
      mesh.thinInstanceSetBuffer('matrix', matrices, 16, true);
      // Grenzen über alle Quader: So schneidet Babylon die ganze Gruppe weg, wenn sie aus dem
      // Bild liegt (Frustum-Culling pro Material und Kachel).
      mesh.thinInstanceRefreshBoundingInfo(false);
      mesh.freezeWorldMatrix();
      meshes.push(mesh);
      triangles += 12 * (matrices.length / 16);
    }
    return { root, meshes, triangles };
  }

  dispose(): void {
    this.root.dispose(false, true);
    for (const material of this.materials) material?.dispose();
  }
}
