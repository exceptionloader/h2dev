/** Lesen und Schreiben von Mitschnitt-Dateien (*.hrcap) in Stücken. */
import { closeSync, openSync, readSync } from 'node:fs';
import { readCaptureHeader } from '@heatrush/game-server';

const PIECE_BYTES = 8 << 20;

export interface CaptureFile {
  version: number;
  protocolVersion: number;
  levelId: number;
  /** Die Datensätze hinter dem Kopf, in Stücken. Nur einmal durchlaufen. */
  chunks: Iterable<Uint8Array>;
}

/** Öffnet einen Mitschnitt. Die Datei wird beim Durchlaufen von chunks gelesen und geschlossen. */
export function openCapture(file: string): CaptureFile {
  const fd = openSync(file, 'r');
  let header;
  try {
    const head = new Uint8Array(64);
    const read = readSync(fd, head, 0, head.byteLength, 0);
    header = readCaptureHeader(head.subarray(0, read));
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  const start = header.headerBytes;
  function* chunks(): Generator<Uint8Array> {
    try {
      let position = start;
      for (;;) {
        // Jedes Stück bekommt einen eigenen Puffer: Der Leser darf Teile davon behalten.
        const piece = new Uint8Array(PIECE_BYTES);
        const read = readSync(fd, piece, 0, piece.byteLength, position);
        if (read <= 0) return;
        position += read;
        yield piece.subarray(0, read);
      }
    } finally {
      closeSync(fd);
    }
  }
  return {
    version: header.version,
    protocolVersion: header.protocolVersion,
    levelId: header.levelId,
    chunks: chunks(),
  };
}
