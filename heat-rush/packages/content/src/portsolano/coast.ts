import type { MapBuilder } from './builder';
import { LAND_BOTTOM_Y, SEA_FLOOR_Y, STREET_HALF, STREET_Z, WATER_Y, ROAD_HALF } from './layout';
import { Mat } from './materials';

/**
 * Küste und Rand: Grund unter Wasser in der ganzen Karte (darüber liegt das Land), die
 * Wasserfläche als Darstellung, die Grenzmauern, die Klippe im Osten mit dem Tunnel der
 * Küstenstraße und der Fluss im Norden mit der Grenzbrücke.
 *
 * Der Grund unter Wasser liegt überall: Er ist zugleich die Fangfläche unter der Karte (Kapitel
 * 8.4), und keine Kachel ist leer.
 */

/** Ostkante des Festlands, an der die Klippe beginnt. */
export const CLIFF_X = 952;
/** Ende des Tunnels (dort steht die Absperrung an der Grenze). */
export const TUNNEL_END_X = 1016;
/** Südkante der Stadt (Kaimauer an der Küstenstraße) und Nordkante (Ufer am Fluss). */
export const SOUTH_SHORE_Z = STREET_Z[0]! - STREET_HALF;
export const NORTH_SHORE_Z = STREET_Z[STREET_Z.length - 1]! + STREET_HALF;
/** Westkante des Festlands. */
export const WEST_SHORE_X = -952;
/** Brücke über den Fluss: halbe Breite der Fahrbahn, Ende an der Grenze. */
export const BRIDGE_HALF = 6;
export const BRIDGE_END_Z = 1016;

export function buildCoast(b: MapBuilder): void {
  // Grund unter Wasser: eine Platte pro Kachel.
  b.slab('wf', 'water', Mat.Sand, 1, -1024, 1024, -1024, 1024, SEA_FLOOR_Y, LAND_BOTTOM_Y);

  // Wasserfläche nur als Darstellung: Meer im Süden und Westen, Fluss im Norden.
  const surface = (x0: number, x1: number, z0: number, z1: number): void =>
    b.slab('ws', 'deco', Mat.Water, 2, x0, x1, z0, z1, WATER_Y, WATER_Y - 0.1);
  surface(-1024, CLIFF_X, -1024, SOUTH_SHORE_Z);
  surface(-1024, WEST_SHORE_X, SOUTH_SHORE_Z, NORTH_SHORE_Z);
  surface(-1024, CLIFF_X, NORTH_SHORE_Z, 1024);

  // Grenzmauern an Süd-, West- und Nordrand (über dem Wasser als Wellenbrecher).
  b.slab('bw', 'wall', Mat.Rock, 1, -1024, 1024, -1024, -1016, 6, LAND_BOTTOM_Y);
  b.slab('bw', 'wall', Mat.Rock, 1, -1024, -1016, -1016, 1016, 6, LAND_BOTTOM_Y);
  b.slab('bw', 'wall', Mat.Concrete, 1, -1024, 1024, BRIDGE_END_Z, 1024, 8, LAND_BOTTOM_Y);

  // Klippe im Osten, höher als die Grenzen des Levels. Der Tunnel folgt der Küstenstraße.
  const tunnelZ0 = STREET_Z[0]! - STREET_HALF;
  const tunnelZ1 = STREET_Z[0]! + STREET_HALF;
  b.slab('kl', 'block', Mat.Rock, 2, CLIFF_X, 1024, -1016, tunnelZ0, 40, LAND_BOTTOM_Y);
  b.slab('kl', 'block', Mat.Rock, 2, CLIFF_X, 1024, tunnelZ1, BRIDGE_END_Z, 40, LAND_BOTTOM_Y);
  b.slab('kl', 'block', Mat.Rock, 2, TUNNEL_END_X, 1024, tunnelZ0, tunnelZ1, 40, LAND_BOTTOM_Y);
  b.slab('kt', 'block', Mat.Rock, 2, CLIFF_X, TUNNEL_END_X, tunnelZ0, tunnelZ1, 40, 7);
  // Fahrbahn und Gehwege im Tunnel.
  const z = STREET_Z[0]!;
  b.slab('tr', 'road', Mat.Asphalt, 1, CLIFF_X, TUNNEL_END_X, z - ROAD_HALF, z + ROAD_HALF, 0, -3);
  b.slab('tw', 'sidewalk', Mat.Sidewalk, 1, CLIFF_X, TUNNEL_END_X, tunnelZ0, z - ROAD_HALF, 0, -3);
  b.slab('tw', 'sidewalk', Mat.Sidewalk, 1, CLIFF_X, TUNNEL_END_X, z + ROAD_HALF, tunnelZ1, 0, -3);
  // Absperrung vor dem Fels am Ende, Lampen an der Decke als Darstellung.
  b.aabb(
    'tg',
    'block',
    Mat.ContainerYellow,
    0,
    TUNNEL_END_X - 1,
    TUNNEL_END_X,
    0,
    1.2,
    tunnelZ0,
    tunnelZ1,
  );
  for (let x = CLIFF_X + 8; x < TUNNEL_END_X; x += 16) {
    b.aabb('tl', 'deco', Mat.White, 0, x - 1, x + 1, 6.7, 7, z - 0.3, z + 0.3);
  }
  b.light(CLIFF_X, TUNNEL_END_X, tunnelZ0, tunnelZ1, -1, 7);

  // Grenzbrücke Nord über den Fluss bei x = 0, Fahrbahn bündig mit der Uferstraße.
  b.slab(
    'br',
    'road',
    Mat.Asphalt,
    1,
    -BRIDGE_HALF,
    BRIDGE_HALF,
    NORTH_SHORE_Z,
    BRIDGE_END_Z,
    0,
    -0.8,
  );
  b.slab(
    'bg',
    'wall',
    Mat.Concrete,
    1,
    -BRIDGE_HALF - 0.4,
    -BRIDGE_HALF,
    NORTH_SHORE_Z,
    BRIDGE_END_Z,
    1.1,
    -0.8,
  );
  b.slab(
    'bg',
    'wall',
    Mat.Concrete,
    1,
    BRIDGE_HALF,
    BRIDGE_HALF + 0.4,
    NORTH_SHORE_Z,
    BRIDGE_END_Z,
    1.1,
    -0.8,
  );
  for (const pz of [960, 992]) {
    b.slab('bp', 'block', Mat.Concrete, 1, -3, 3, pz - 1.5, pz + 1.5, -0.8, SEA_FLOOR_Y);
  }
  // Schlagbaum an der Grenze als Darstellung, Licht auf der Brücke.
  b.aabb(
    'bs',
    'deco',
    Mat.White,
    0,
    -BRIDGE_HALF,
    BRIDGE_HALF,
    1.0,
    1.2,
    BRIDGE_END_Z - 2.2,
    BRIDGE_END_Z - 2,
  );
  b.light(-BRIDGE_HALF, BRIDGE_HALF, NORTH_SHORE_Z, BRIDGE_END_Z, -1, 8);
}
