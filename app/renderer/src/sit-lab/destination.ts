/**
 * Leg targets the lab's planning methods ask the motion model for, derived from the seat's destination: where the
 * knees and ankles of a seated body should be.
 */
import { CAPSULE_RADII } from '../rooms/contact-body.js';
import type { RestLegLengths } from '../rooms/scene-actions.js';
import type { Vec3 } from '../rooms/pose-math.js';
import type { Destination } from '../rooms/seat-destination.js';

export interface LegPoints {
  leftKnee: Vec3;
  rightKnee: Vec3;
  leftAnkle: Vec3;
  rightAnkle: Vec3;
}

export interface LegSpec {
  /** Metres the knees go past the seat's front edge. */
  kneeOverhang: number;
  /** Metres the ankles go in front of the knees beyond a straight shin (which only just reaches the floor). */
  footForward: number;
}

/**
 * The knee and ankle positions a seated body should have: knees one thigh radius above the surface, a hip width
 * apart and past the front edge (but within the thigh's reach of the pelvis); ankles on the floor in front of them.
 */
export function legPoints(
  dest: Destination,
  legs: RestLegLengths,
  hipHalfSpacing: number,
  spec: LegSpec,
): LegPoints {
  const thigh = legs.thigh * dest.scale;
  const shin = legs.shin * dest.scale;
  const kneeY = dest.surfaceY + CAPSULE_RADII.thigh * dest.bodyFactor;
  const reach = Math.sqrt(Math.max(thigh * thigh - (kneeY - dest.pelvisY) ** 2, 0));
  const ahead = Math.min(dest.frontEdge + spec.kneeOverhang, reach);
  const ankleFloor = dest.footFloorY + legs.ankleHeight * dest.scale;
  const drop = kneeY - ankleFloor;
  const reachesFloor = drop > 0 && drop < shin;
  const straightStep = reachesFloor ? Math.sqrt(shin * shin - drop * drop) : 0;
  const step = straightStep + spec.footForward;
  const ankleY = reachesFloor ? ankleFloor : kneeY - shin;
  const point = (side: 1 | -1, along: number, y: number): Vec3 => [
    dest.sitPoint[0] + dest.forward[0] * along + dest.left[0] * side * hipHalfSpacing,
    y,
    dest.sitPoint[2] + dest.forward[1] * along + dest.left[1] * side * hipHalfSpacing,
  ];
  return {
    leftKnee: point(1, ahead, kneeY),
    rightKnee: point(-1, ahead, kneeY),
    leftAnkle: point(1, ahead + step, ankleY),
    rightAnkle: point(-1, ahead + step, ankleY),
  };
}
