import {
  EVENTS_HEADER_BYTES,
  EventType,
  ID_SELF,
  MAX_EVENTS_BYTES,
  MAX_EVENTS_PER_MESSAGE,
  eventSize,
  type Faction,
  type ServerEvent,
} from '@heatrush/protocol';
import type { Player } from '../world/player';
import type { EntityRef } from '../world/vehicle';

/** Wer ein Ereignis bekommt. Die Netzschicht entscheidet, nie das System selbst. */
export type EventRecipients =
  /** Genau ein Spieler. */
  | { kind: 'player'; id: number }
  /**
   * Alle, denen mindestens eine dieser Entitäten in diesem Tick übertragen wird (dasselbe
   * Interest-Set wie die Snapshots). Eine Figur ist nie Zeuge ihrer selbst: Wer selbst etwas
   * erfahren soll, bekommt ein eigenes Ereignis an 'player'. Seit M5 als EntityRef (ARCHITECTURE
   * 2.4): Figuren ({ kind: 'player', id }), Fahrzeuge und NPCs. Eine bloße Zahl gibt es nicht
   * mehr, damit keine Player.id mit einer Fahrzeug- oder NPC-ID verwechselt wird.
   */
  | { kind: 'witnesses'; of: readonly EntityRef[] }
  /** Alle verbundenen Spieler einer Seite. Nie mit einer Entität oder einem Ort (World.emit prüft). */
  | { kind: 'faction'; faction: Faction }
  /** Alle verbundenen Spieler. Nie mit einer Entität oder einem Ort (World.emit prüft). */
  | { kind: 'all' };

/**
 * Ein Ereignis, wie ein System es abgibt. Entitäts-Felder (shooter, victim, suspect) tragen
 * Shard-IDs. Die Netzschicht übersetzt sie pro Empfänger in dessen Handles, die Shard-ID eines
 * Fremden verlässt den Server nie.
 */
export interface OutgoingEvent {
  event: ServerEvent;
  to: EventRecipients;
  /**
   * Shard-IDs weiterer Figuren, die event verrät, ohne sie in einem Feld zu nennen (z. B. das
   * Opfer, an dem eine Schussbahn endet). Nur wer sie alle übertragen bekommt, erhält event.
   */
  needs?: readonly number[];
  /**
   * Verhüllte Fassung für Empfänger, die eine genannte oder in needs stehende Figur nicht
   * übertragen bekommen. Fehlt sie, bekommen diese Empfänger nichts. Ein Ereignis verrät nie
   * mehr als der Snapshot.
   */
  veiled?: ServerEvent;
}

/** Höchstens so viele Ereignisse pro Client und Tick, ältere zuerst. Der Rest verfällt. */
export const MAX_EVENTS_PER_CLIENT_TICK = MAX_EVENTS_PER_MESSAGE;

/**
 * Liefert zu einem Fahrzeug oder NPC das Handle, unter dem der Client des Betrachters ihn hält
 * (0 = hält er nicht). Figuren gehen über die Shard-ID.
 */
export type RefHandle = (ref: EntityRef) => number;

const NO_REFS: RefHandle = () => 0;

/** Ist der Zeuge w eine Entität, die der Betrachter (nicht er selbst) übertragen bekommt? */
function seesWitness(
  viewer: Player,
  transmitted: { has(id: number): boolean },
  refHandle: RefHandle,
  witness: EntityRef,
): boolean {
  if (witness.kind === 'player') return witness.id !== viewer.id && transmitted.has(witness.id);
  return refHandle(witness) !== 0;
}

/**
 * Ob ein Ereignis an diesen Betrachter geht. transmitted: Shard-IDs, die sein Client kennt.
 * refHandle: Fahrzeuge und NPCs, die er hält (seit M5, ohne: keine).
 */
export function isRecipient(
  viewer: Player,
  transmitted: { has(id: number): boolean },
  to: EventRecipients,
  refHandle: RefHandle = NO_REFS,
): boolean {
  switch (to.kind) {
    case 'player':
      return to.id === viewer.id;
    case 'witnesses':
      return to.of.some((witness) => seesWitness(viewer, transmitted, refHandle, witness));
    case 'faction':
      return to.faction === viewer.faction;
    case 'all':
      return true;
  }
}

/**
 * Übersetzt die Entitäts-Felder eines Ereignisses in die IDs des Empfängers. handleOf liefert
 * zu einer Shard-ID sein Handle oder seinen Team-Platz, 0 für "kennt er nicht". Die eigene
 * Figur wird zu ID_SELF. Liefert null, wenn das Ereignis eine Figur nennt, die der Empfänger
 * nicht kennt.
 */
export function translateEvent(
  event: ServerEvent,
  viewer: Player,
  handleOf: (id: number) => number,
  refHandle: RefHandle = NO_REFS,
): ServerEvent | null {
  const map = (id: number): number => (id === viewer.id ? ID_SELF : handleOf(id) || -1);
  switch (event.type) {
    case EventType.Crash: {
      // Seit M5: Das System nennt Vehicle.id, der Empfänger bekommt nur sein Handle.
      CRASH_REF.id = event.vehicle;
      const vehicle = refHandle(CRASH_REF);
      return vehicle === 0 ? null : { ...event, vehicle };
    }
    case EventType.Shot: {
      const shooter = map(event.shooter);
      return shooter < 0 ? null : { ...event, shooter };
    }
    case EventType.Died:
    case EventType.Stunned: {
      const victim = map(event.victim);
      return victim < 0 ? null : { ...event, victim };
    }
    case EventType.Arrested: {
      const suspect = map(event.suspect);
      return suspect < 0 ? null : { ...event, suspect };
    }
    default:
      return event;
  }
}

/** Wiederverwendet: refHandle liest den Verweis nur während des Aufrufs. */
const CRASH_REF: { kind: 'vehicle'; id: number } = { kind: 'vehicle', id: 0 };

/**
 * Rang eines Ereignisses, wenn nicht alle ins Paket passen (kleiner = wichtiger):
 * 0 alles, was den Spielstand betrifft (Treffer, Schaden, Tod, Verhaftung, Inhalt eines
 * Containers, Feed), 1 die Spur des eigenen Schusses, 2 Geräusche, 3 fremde Schuss-Spuren.
 * In einem großen Gefecht verfällt so eine fremde Spur, nie der eigene Treffer oder der Inhalt
 * des Containers, den man gerade geöffnet hat, egal in welcher Reihenfolge die Systeme senden.
 */
export const EVENT_RANKS = 4;

export function eventRank(event: ServerEvent, to: EventRecipients): number {
  switch (event.type) {
    case EventType.Shot:
      return to.kind === 'player' ? 1 : 3;
    case EventType.Sound:
      return 2;
    default:
      return 0;
  }
}

// Arbeitsfelder für selectEvents: pro Betrachter neu gefüllt, damit im Tick nichts entsteht.
const candidates: ServerEvent[] = [];
const ranks: number[] = [];
const sizes: number[] = [];
const taken: boolean[] = [];

/**
 * Wählt die Ereignisse eines Betrachters für diesen Tick und übersetzt sie in seine IDs. Mehr
 * als MAX_EVENTS_PER_CLIENT_TICK oder maxBytes (Paket samt Kopf) werden nicht gesendet, sondern
 * gezählt (dropped). Sie kommen auch später nicht nach.
 *
 * Reicht der Platz nicht, entscheidet zuerst der Rang (eventRank), innerhalb eines Rangs gehen
 * ältere vor. Im Paket stehen die gewählten Ereignisse wieder in der Reihenfolge von world.emit.
 *
 * @param handleOf Shard-ID -> Handle oder Team-Platz, den der Client des Betrachters kennt (0 = keiner)
 * @param refHandle seit M5: Fahrzeug oder NPC -> Handle, das der Client hält (0 = keins)
 */
export function selectEvents(
  viewer: Player,
  handleOf: (id: number) => number,
  events: readonly OutgoingEvent[],
  maxBytes: number = MAX_EVENTS_BYTES,
  refHandle: RefHandle = NO_REFS,
): { events: ServerEvent[]; bytes: number; dropped: number } {
  const transmitted = { has: (id: number): boolean => handleOf(id) !== 0 };
  const knows = (id: number): boolean => id === viewer.id || handleOf(id) !== 0;
  let count = 0;
  let total = EVENTS_HEADER_BYTES;
  for (const outgoing of events) {
    if (!isRecipient(viewer, transmitted, outgoing.to, refHandle)) continue;
    let event: ServerEvent | null = null;
    if (outgoing.needs === undefined || outgoing.needs.every(knows)) {
      event = translateEvent(outgoing.event, viewer, handleOf, refHandle);
    }
    if (event === null && outgoing.veiled !== undefined) {
      event = translateEvent(outgoing.veiled, viewer, handleOf, refHandle);
    }
    // Nennt auch die verhüllte Fassung jemanden, den er nicht kennt, erfährt er nichts.
    if (event === null) continue;
    const size = eventSize(event);
    candidates[count] = event;
    ranks[count] = eventRank(event, outgoing.to);
    sizes[count] = size;
    count++;
    total += size;
  }
  candidates.length = count;
  if (count === 0) return { events: [], bytes: 0, dropped: 0 };
  // Der Normalfall: Alles passt.
  if (count <= MAX_EVENTS_PER_CLIENT_TICK && total <= maxBytes) {
    return { events: candidates.slice(), bytes: total, dropped: 0 };
  }

  let bytes = EVENTS_HEADER_BYTES;
  let chosen = 0;
  for (let index = 0; index < count; index++) taken[index] = false;
  for (let rank = 0; rank < EVENT_RANKS; rank++) {
    for (let index = 0; index < count; index++) {
      if (ranks[index] !== rank) continue;
      if (chosen >= MAX_EVENTS_PER_CLIENT_TICK || bytes + sizes[index]! > maxBytes) continue;
      taken[index] = true;
      chosen++;
      bytes += sizes[index]!;
    }
  }
  const selected: ServerEvent[] = [];
  for (let index = 0; index < count; index++) {
    if (taken[index]) selected.push(candidates[index]!);
  }
  return { events: selected, bytes: chosen > 0 ? bytes : 0, dropped: count - chosen };
}

/**
 * Obergrenze der Bytes, die die Ereignisse dieses Ticks für einen Betrachter brauchen können
 * (Paket samt Kopf, höchstens MAX_EVENTS_BYTES). mayKnow: Shard-IDs, die er nach dem Snapshot
 * dieses Ticks kennen kann, mayKnowRef dasselbe für Fahrzeuge und NPCs (seit M5). Damit
 * reserviert net den Platz, bevor der Snapshot gebaut wird.
 */
export function reserveEventBytes(
  viewer: Player,
  mayKnow: { has(id: number): boolean },
  events: readonly OutgoingEvent[],
  mayKnowRef: RefHandle = NO_REFS,
): number {
  let bytes = EVENTS_HEADER_BYTES;
  let count = 0;
  for (const outgoing of events) {
    if (!isRecipient(viewer, mayKnow, outgoing.to, mayKnowRef)) continue;
    bytes += Math.max(
      eventSize(outgoing.event),
      outgoing.veiled === undefined ? 0 : eventSize(outgoing.veiled),
    );
    count++;
    // Mehr als die Grenze geht nie raus: Welche Ereignisse dann verfallen, entscheidet der Rang.
    if (bytes >= MAX_EVENTS_BYTES) return MAX_EVENTS_BYTES;
  }
  return count > 0 ? bytes : 0;
}
