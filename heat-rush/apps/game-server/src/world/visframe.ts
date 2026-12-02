import { Button, PlayerStatus, packEnv } from '@heatrush/protocol';
import type { EnvSystem, HideSystem } from '../systems/api';
import { VIS_OCCLUDER_BYTES, VIS_SLOTS, VisFlag, type VisFrame } from '../visibility/types';
import type { FogLimits } from '../limits';
import type { Player } from './player';
import type { World } from './world';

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
  frame.env = env ? packEnv(env.current()) : 0;
  frame.flags.fill(0);
  let count = 0;
  for (const player of world.players.values()) {
    const slot = player.visSlot;
    if (slot < 0 || slot >= VIS_SLOTS) continue;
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
