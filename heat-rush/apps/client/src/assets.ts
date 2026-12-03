/*
 * Decoder für Texturen und Modelle vom eigenen Ursprung (Kapitel 10, docs/design/M5.md 6). Babylon
 * lädt KTX2-, Draco- und Meshopt-Decoder sonst von seinem CDN. Hier zeigen alle Adressen auf
 * Dateien, die Vite aus node_modules mit ausliefert, also auf denselben Ursprung wie das Spiel.
 * Eine CSP nur für den eigenen Ursprung (perf:csp) lässt damit alles durch, was das Spiel braucht.
 *
 * Der KTX2-Decoder selbst liegt als ES-Modul im Bundle. Babylon lädt ihn sonst als Skript nach,
 * und die fertige Datei aus dem Paket verweist auf eine Source-Map, die nie ausgeliefert wird.
 *
 * Rapier steckt als Base64 im JavaScript (rapier3d-deterministic-compat) und braucht keine URL.
 */
import { DracoDecoder } from '@babylonjs/core/Meshes/Compression/dracoDecoder';
import { MeshoptCompression } from '@babylonjs/core/Meshes/Compression/meshoptCompression';
import { KhronosTextureContainer2 } from '@babylonjs/core/Misc/khronosTextureContainer2';
import * as Ktx2Decoder from '@babylonjs/ktx2decoder';
import dracoFallbackUrl from '@babylonjs/core/assets/Draco/draco_decoder_gltf.js?url';
import dracoWasmBinaryUrl from '@babylonjs/core/assets/Draco/draco_decoder_gltf.wasm?url';
import dracoWasmUrl from '@babylonjs/core/assets/Draco/draco_wasm_wrapper_gltf.js?url';
import mscTranscoderJsUrl from '@babylonjs/ktx2decoder/wasm/msc_basis_transcoder.js?url';
import mscTranscoderWasmUrl from '@babylonjs/ktx2decoder/wasm/msc_basis_transcoder.wasm?url';
import uastcAstcUrl from '@babylonjs/ktx2decoder/wasm/uastc_astc.wasm?url';
import uastcBc7Url from '@babylonjs/ktx2decoder/wasm/uastc_bc7.wasm?url';
import uastcR8Url from '@babylonjs/ktx2decoder/wasm/uastc_r8_unorm.wasm?url';
import uastcRg8Url from '@babylonjs/ktx2decoder/wasm/uastc_rg8_unorm.wasm?url';
import uastcRgbaSrgbUrl from '@babylonjs/ktx2decoder/wasm/uastc_rgba8_srgb_v2.wasm?url';
import uastcRgbaUnormUrl from '@babylonjs/ktx2decoder/wasm/uastc_rgba8_unorm_v2.wasm?url';
import zstdUrl from '@babylonjs/ktx2decoder/wasm/zstddec.wasm?url';
import { MeshoptDecoder } from 'meshoptimizer/decoder';

/** Alle Adressen der Decoder, wie sie der Build ausliefert. */
export const DECODER_URLS = Object.freeze({
  ktx2: {
    wasmUASTCToASTC: uastcAstcUrl,
    wasmUASTCToBC7: uastcBc7Url,
    wasmUASTCToRGBA_UNORM: uastcRgbaUnormUrl,
    wasmUASTCToRGBA_SRGB: uastcRgbaSrgbUrl,
    wasmUASTCToR8_UNORM: uastcR8Url,
    wasmUASTCToRG8_UNORM: uastcRg8Url,
    jsMSCTranscoder: mscTranscoderJsUrl,
    wasmMSCTranscoder: mscTranscoderWasmUrl,
    wasmZSTDDecoder: zstdUrl,
  },
  draco: {
    wasmUrl: dracoWasmUrl,
    wasmBinaryUrl: dracoWasmBinaryUrl,
    fallbackUrl: dracoFallbackUrl,
  },
});

/**
 * Gehört die Adresse zum eigenen Ursprung? Erlaubt sind nur Pfade ohne Schema und Host
 * (relativ oder ab der Wurzel), keine Protokoll-relativen Adressen wie "//cdn...".
 */
export function isSameOriginPath(url: string): boolean {
  if (url.length === 0 || url.startsWith('//') || url.includes('\\')) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(url);
}

/** Alle Decoder-Adressen in einer Liste (für die Prüfung beim Start und im Test). */
export function decoderUrls(): string[] {
  return [...Object.values(DECODER_URLS.ktx2), ...Object.values(DECODER_URLS.draco)];
}

/** Meshopt ohne Skript-Nachladen: Der Decoder liegt als Modul im Bundle (WASM eingebettet). */
const localMeshopt = {
  async decodeGltfBufferAsync(
    source: Uint8Array,
    count: number,
    stride: number,
    mode: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES',
    filter?: string,
  ): Promise<Uint8Array> {
    await MeshoptDecoder.ready;
    const target = new Uint8Array(count * stride);
    MeshoptDecoder.decodeGltfBuffer(target, count, stride, source, mode, filter);
    return target;
  },
  dispose(): void {},
};

let configured = false;

/**
 * Stellt alle Decoder auf den eigenen Ursprung um. Einmal beim Start, vor dem ersten Laden
 * eines Modells oder einer Textur. Ohne Worker: Ein Worker aus einem Blob bräuchte eine
 * weitere CSP-Ausnahme, und Platzhalter-Assets sind klein.
 */
export function configureDecoders(): void {
  if (configured) return;
  configured = true;
  for (const url of decoderUrls()) {
    if (!isSameOriginPath(url)) throw new Error(`Decoder nicht vom eigenen Ursprung: ${url}`);
  }
  // Leere Adresse statt CDN: Fehlt das Modul doch einmal, schlägt das Laden fehl (fail closed).
  Object.assign(KhronosTextureContainer2.URLConfig, DECODER_URLS.ktx2, { jsDecoderModule: '' });
  KhronosTextureContainer2.DefaultNumWorkers = 0;
  // Ohne Worker setzt Babylon die Adressen nicht selbst in das Modul (nur beim Skript-Laden).
  const urls = DECODER_URLS.ktx2;
  Ktx2Decoder.LiteTranscoder_UASTC_ASTC.WasmModuleURL = urls.wasmUASTCToASTC;
  Ktx2Decoder.LiteTranscoder_UASTC_BC7.WasmModuleURL = urls.wasmUASTCToBC7;
  Ktx2Decoder.LiteTranscoder_UASTC_RGBA_UNORM.WasmModuleURL = urls.wasmUASTCToRGBA_UNORM;
  Ktx2Decoder.LiteTranscoder_UASTC_RGBA_SRGB.WasmModuleURL = urls.wasmUASTCToRGBA_SRGB;
  Ktx2Decoder.LiteTranscoder_UASTC_R8_UNORM.WasmModuleURL = urls.wasmUASTCToR8_UNORM;
  Ktx2Decoder.LiteTranscoder_UASTC_RG8_UNORM.WasmModuleURL = urls.wasmUASTCToRG8_UNORM;
  Ktx2Decoder.MSCTranscoder.JSModuleURL = urls.jsMSCTranscoder;
  Ktx2Decoder.MSCTranscoder.WasmModuleURL = urls.wasmMSCTranscoder;
  Ktx2Decoder.ZSTDDecoder.WasmModuleURL = urls.wasmZSTDDecoder;
  // Ist das Modul gesetzt, lädt Babylon kein Skript nach (khronosTextureContainer2._Initialize).
  (KhronosTextureContainer2 as unknown as { _KTX2DecoderModule: unknown })._KTX2DecoderModule =
    Ktx2Decoder;
  DracoDecoder.DefaultConfiguration = { ...DECODER_URLS.draco, numWorkers: 0 };
  MeshoptCompression.Configuration = { decoder: { url: '' } };
  // Babylon lädt sonst ein Skript vom CDN und erwartet ein globales MeshoptDecoder.
  (MeshoptCompression as unknown as { _Default: unknown })._Default = localMeshopt;
}
