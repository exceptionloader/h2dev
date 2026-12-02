import {
  EntityFlag,
  LEAD_MAX,
  LEAD_MIN,
  LEAD_UNKNOWN,
  MAX_SNAPSHOT_ENTITIES,
  PlayerStatus,
  StateFlag,
  encodeServerMessage,
  packEntityPitch,
  packLook,
  type PlayerEntity,
  type SelfState,
} from '@heatrush/protocol';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type { Connection } from './connection';
import { selectEvents, type OutgoingEvent } from './events';
import type { InterestPolicy } from './interest';

/**
 * Baut pro Betrachter und Tick genau ein Snapshot-Paket und höchstens ein Events-Paket.
 * Reihenfolge auf der Leitung: neue Stammdaten (PlayerInfo), Snapshot, Events. So kennt der
 * Client jede Figur, die ein Ereignis nennt, bevor das Ereignis ankommt.
 */
export class SnapshotWriter {
  /** Clients, die in diesem Tick Ereignisse verloren haben, und wie viele es zusammen waren. */
  private droppedClients = 0;
  private droppedCount = 0;

  constructor(
    private readonly world: World,
    private readonly interest: InterestPolicy,
  ) {}

  /**
   * Sendet Snapshot und Ereignisse dieses Ticks an einen Client. Pausiert die Verbindung
   * (keine Bestätigungen, voller Sendepuffer), gehen auch die Ereignisse nicht raus: Der nächste
   * Snapshot trägt ohnehin den vollen Zustand.
   */
  send(conn: Connection, viewer: Player, nowMs: number, events: readonly OutgoingEvent[]): void {
    const tick = this.world.tick;
    const limits = this.world.limits;
    // Ohne Bestätigungen gibt es keine neuen Snapshots (siehe ackKickTicks für die Trennung).
    // Pausiert wird, wenn etwas unbestätigt ist UND die Bestätigungen stehen geblieben sind.
    // Der bloße Abstand zum bestätigten Tick taugt dafür nicht: Bei hoher, gleichmäßiger Latenz
    // ist er immer groß, und jede Bestätigung gäbe dann nur einen einzigen Snapshot frei. Erst
    // ein sehr großer Abstand pausiert auch bei fortschreitenden Bestätigungen: Die Leitung
    // fließt dann langsamer ab, als der Server sendet, und der Stau wüchse ohne Ende.
    const unackedTicks = viewer.lastSentSnapshotTick - viewer.lastAckedTick;
    if (
      unackedTicks > 0 &&
      (tick - viewer.lastAckProgressTick > limits.ackPauseTicks ||
        unackedTicks > limits.ackMaxLagTicks)
    ) {
      return;
    }
    if (conn.bufferedAmount() > limits.maxSendBufferBytes) return;

    const lead =
      viewer.lastReceivedTick === 0
        ? LEAD_UNKNOWN
        : Math.max(LEAD_MIN, Math.min(LEAD_MAX, viewer.lastReceivedTick - tick));
    // Der Client erfährt jetzt, dass seine Eingaben zu spät kommen, und stellt seine Uhr vor.
    // Sind dabei noch ältere Eingaben unterwegs, landet er kurz zu weit vorn (Schonfrist).
    if (lead !== LEAD_UNKNOWN && lead <= 0) {
      viewer.earlyGraceUntilTick = tick + limits.earlyGraceTicks;
    }

    const entities: PlayerEntity[] = [];
    const transmitted = new Set<number>();
    for (const other of this.world.players.values()) {
      if (other === viewer) continue;
      if (!this.interest.isRelevant(viewer, other)) continue;
      if (entities.length >= MAX_SNAPSHOT_ENTITIES) break;
      if (!viewer.known.has(other.id)) {
        viewer.known.add(other.id);
        // Nur ID und Name. Die Seite geht nie als Datenfeld an andere: Wer Polizist ist, sieht
        // man an der Uniform (PlayerEntity.look), mehr erfährt ein Client nicht.
        conn.send(encodeServerMessage({ type: 'playerInfo', id: other.id, name: other.name }));
      }
      entities.push(this.entityOf(viewer, other));
      transmitted.add(other.id);
    }
    // Wer nicht mehr übertragen wird, gilt beim Client wieder als unbekannt.
    if (viewer.known.size > transmitted.size) {
      for (const id of viewer.known) {
        if (!transmitted.has(id)) viewer.known.delete(id);
      }
    }

    conn.send(
      encodeServerMessage({ type: 'snapshot', tick, lead, self: this.selfOf(viewer), entities }),
    );
    viewer.recordSnapshotSent(tick, nowMs);

    if (events.length === 0) return;
    const selected = selectEvents(viewer, transmitted, events);
    if (selected.dropped > 0) {
      viewer.droppedEvents += selected.dropped;
      this.droppedClients++;
      this.droppedCount += selected.dropped;
    }
    if (selected.events.length > 0) {
      conn.send(encodeServerMessage({ type: 'events', tick, events: selected.events }));
    }
  }

  /**
   * Schließt den Tick ab, nachdem alle Clients bedient sind: höchstens eine Telemetrie-Zeile
   * für alle verworfenen Ereignisse des Ticks. Eine Zeile pro Client wären in einem großen
   * Gefecht 80 pro Tick, und wer ein Gefecht anzettelt, könnte damit das Protokoll fluten. Pro
   * Spieler zählt weiter Player.droppedEvents.
   */
  endTick(): void {
    if (this.droppedClients === 0) return;
    this.world.telemetry.emit({
      type: 'events_dropped',
      tick: this.world.tick,
      clients: this.droppedClients,
      count: this.droppedCount,
    });
    this.droppedClients = 0;
    this.droppedCount = 0;
  }

  /** Eigener Zustand: Grundwerte, dann trägt jedes System seinen Teil ein. */
  selfOf(player: Player): SelfState {
    const out: SelfState = {
      state: player.state,
      health: 0,
      status: PlayerStatus.Alive,
      statusTicks: 0,
      heat: 0,
      slot: player.input.slot,
      ammo: 0,
      reserve: 0,
      burst: 0,
      flags: 0,
    };
    for (const system of this.world.systems) system.writeSelf?.(player, out);
    return out;
  }

  /** Was viewer von target sieht: nur, was man der Figur ansieht. */
  entityOf(viewer: Player, target: Player): PlayerEntity {
    const out: PlayerEntity = {
      id: target.id,
      x: target.state.x,
      y: target.state.y,
      z: target.state.z,
      yaw: target.yaw,
      pitch: packEntityPitch(target.pitch),
      // StateFlag.JumpHeld wird bewusst nicht durchgereicht: Es hat denselben Wert wie Aiming.
      flags: (target.state.flags & StateFlag.Grounded) !== 0 ? EntityFlag.Grounded : 0,
      status: PlayerStatus.Alive,
      look: packLook(target.input.slot, target.faction),
    };
    for (const system of this.world.systems) system.writeEntity?.(viewer, target, out);
    return out;
  }
}
