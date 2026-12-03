import { Button, PlayerStatus, packEnv } from '@heatrush/protocol';
import { forwardSpeedOf } from '@heatrush/sim';
import type { EnvSystem, HideSystem } from '../systems/api';
import {
  PLAYER_VIS_SLOTS,
  VEHICLE_SLOTS,
  VEHICLE_SLOT_BASE,
  VIS_OCCLUDER_BYTES,
  VisFlag,
  type VisFrame,
} from '../visibility/types';
import type { FogLimits } from '../limits';
import type { Player } from './player';
import type { World } from './world';

/** Wiederverwendet: env.viewRange liest den Verweis nur während des Aufrufs. */
const vehicleRef: { kind: 'vehicle'; id: number } = { kind: 'vehicle', id: 0 };

function isVehicleSlot(slot: number): boolean {
  return slot >= VEHICLE_SLOT_BASE && slot < VEHICLE_SLOT_BASE + VEHICLE_SLOTS;
}

/** Was der Frame über den Status einer Figur wissen muss. lifecycle liefert es. */
interface StatusSource {
  statusOf(player: Player): PlayerStatus;
}

/**
 * Vorhalt eines Betrachters in Metern (docs/design/M3.md 4.2 Punkt 2): die Strecke, die eine
 * Figur läuft, bis ihr Bild bei ihm ankommt. Aus der gemessenen Umlaufzeit, mit fester Unter-
 * und Obergrenze: Wer Latenz vortäuscht, bekommt nicht mehr als 2,8 m.
 */
export function leadReach(rttMs: number, fog: FogLimits): number {
  // Der Vergleich schließt NaN aus.
  const rtt = rttMs > 0 ? rttMs : 0;
  const ms = Math.max(fog.leadMinMs, Math.min(fog.leadMaxMs, rtt + fog.leadBaseMs));
  return (fog.leadSpeed * ms) / 1000;
}

/**
 * Füllt den Frame für die Sichtbarkeitsberechnung aus der Welt. Läuft im Haupt-Thread nach
 * allen Systemen eines Ticks und schreibt nur in vorhandene Felder (keine Allokation).
 *
 * Im Frame steht nichts, was ein Client frei wählen könnte, außer seiner Blickrichtung, und die
 * ist schon vom Decoder auf ihren Wertebereich geprüft.
 */
export function fillVisFrame(frame: VisFrame, world: World): void {
  const fog = world.limits.fog;
  const env = world.findSystem<EnvSystem>('env');
  const hide = world.findSystem<HideSystem>('hide');
  const life = world.findSystem<StatusSource & { name: string }>('lifecycle');

  frame.tick = world.tick;
  // Das Byte trägt nur Wetter und Nacht. Übergänge stehen in viewRange pro Slot (seit M5).
  frame.env = env ? packEnv({ weather: env.current().weather, night: env.isNight() }) : 0;
  frame.flags.fill(0);
  frame.vehicleSlot.fill(0);
  let count = 0;
  for (const player of world.players.values()) {
    const slot = player.visSlot;
    if (slot < 0 || slot >= PLAYER_VIS_SLOTS) continue;
    if (slot >= count) count = slot + 1;
    const hideSpot = hide ? hide.spotOf(player) : 0;
    const status = life ? life.statusOf(player) : PlayerStatus.Alive;
    let flags = 0;
    // Ziel ist nur, wer Teil der Welt ist.
    if (!player.detached) flags |= VisFlag.Target;
    // Eine Zeile braucht nur, wer verbunden ist und Entitäten bekommt: Tote und Häftlinge
    // sehen nur ihr Team (Prompt 8.2), dafür rechnet niemand Strahlen.
    const sees = status !== PlayerStatus.Dead && status !== PlayerStatus.Jailed;
    if (player.connected && sees && (!player.detached || hideSpot !== 0)) {
      flags |= VisFlag.Viewer;
    }
    if ((player.input.buttons & Button.Aim) !== 0 && status === PlayerStatus.Alive) {
      flags |= VisFlag.Aiming;
    }
    if (hideSpot !== 0) flags |= VisFlag.Hidden;
    // Seit M5: Wer sitzt, schaut von den Blickpunkten am Fahrzeug aus (4.9).
    const mount = player.mount;
    if (mount !== null) {
      const vehicle = world.vehicles.get(mount.vehicle);
      if (vehicle !== undefined && isVehicleSlot(vehicle.visSlot)) {
        flags |= VisFlag.Vehicle;
        frame.vehicleSlot[slot] = vehicle.visSlot;
      }
    }
    frame.flags[slot] = flags;
    frame.x[slot] = player.state.x;
    frame.y[slot] = player.state.y;
    frame.z[slot] = player.state.z;
    // Die Blickrichtung der Eingabe, wie die Server-Kamera sie benutzt (auch wenn die Figur
    // eingefroren ist und ihr Körper sich nicht mitdreht).
    frame.yaw[slot] = player.input.yaw;
    frame.pitch[slot] = player.input.pitch;
    frame.reach[slot] = leadReach(player.rttMs, fog);
    frame.viewRange[slot] = env ? env.viewRange(player) : 0;
    frame.hideSpot[slot] = hideSpot;
  }

  // Seit M5: Spielerfahrzeuge in ihren Slots (docs/design/M5.md 4.9). Ziel ist jedes Fahrzeug mit
  // Platz, die Zielpunkte (Dachmitte, Ecken) rechnet die Sichtbarkeit aus Lage und Modell.
  for (const vehicle of world.vehicles.values()) {
    const slot = vehicle.visSlot;
    if (!isVehicleSlot(slot)) continue;
    if (slot >= count) count = slot + 1;
    const state = vehicle.state;
    frame.flags[slot] = VisFlag.Target | VisFlag.Vehicle;
    frame.x[slot] = state.x;
    frame.y[slot] = state.y;
    frame.z[slot] = state.z;
    frame.qx[slot] = state.qx;
    frame.qy[slot] = state.qy;
    frame.qz[slot] = state.qz;
    frame.qw[slot] = state.qw;
    frame.model[slot] = vehicle.def.id;
    frame.speed[slot] = forwardSpeedOf(state);
    frame.yaw[slot] = 0;
    frame.pitch[slot] = 0;
    frame.reach[slot] = 0;
    frame.hideSpot[slot] = 0;
    vehicleRef.id = vehicle.id;
    frame.viewRange[slot] = env ? env.viewRange(vehicleRef) : 0;
  }
  frame.count = count;

  const sim = world.sim;
  frame.occluderRevision = sim.occluderRevision;
  frame.occluders.fill(0);
  const ids = sim.occluderIds();
  const limit = Math.min(ids.length, VIS_OCCLUDER_BYTES * 8);
  for (let index = 0; index < limit; index++) {
    if (sim.isOccluderActive(ids[index]!)) frame.occluders[index >> 3]! |= 1 << (index & 7);
  }
}
