/**
 * Fahrspuren, Gehwege, Fahrpläne und Sperr-Stellen von Port Solano. NUR SERVERSEITIG.
 *
 * Für traffic und pedestrians (M5-E): Beim Rundenstart einen Startwert aus world.random ziehen und
 * damit die Fahrpläne bauen. Danach ist jede Plan-Lage eine reine Funktion aus Tick und Index:
 *
 *   const plan = new TrafficPlan(content.laneGraph, planSeed, limits.traffic.planVehicles,
 *     content.parking.length);
 *   plan.poseAt(index, world.tick, pose);
 */
export {
  MAX_LANE_SPEED,
  MAX_WALK_SPEED,
  MIN_LANE_SPEED,
  MIN_WALK_SPEED,
  SECTION_STRIDE,
  SIDEWALK_OFFSET,
  SectionKind,
  TURN_HALT_TICKS,
  TURN_RADIUS,
  TURN_SPEED,
  buildLaneGraph,
  buildSidewalks,
  circuitPose,
  nearestLane,
  traceFaces,
  type Circuit,
  type CircuitPose,
  type LaneGraph,
  type LaneSegment,
} from './lanes';
export {
  PAINT_COUNT,
  PEDESTRIAN_HEADWAY_TICKS,
  PedestrianPlan,
  TrafficPlan,
  VEHICLE_HEADWAY_TICKS,
  VEHICLE_MIN_GAP,
  allocate,
  guaranteedGap,
  mix32,
} from './schedule';
export { SITE_CLEARANCE, buildRoadblockSites, type RoadblockSite } from './sites';
