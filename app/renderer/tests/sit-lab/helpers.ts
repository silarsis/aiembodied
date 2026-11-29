import type { PoseRig } from '../../src/rooms/pose-rig.js';
import type { Pose } from '../../src/rooms/pose-math.js';
import type { RoomPhysics } from '../../src/rooms/room-physics.js';
import type { StreamRequestPlan } from '../../src/rooms/scene-actions.js';
import type { MethodContext, MotionClip } from '../../src/sit-lab/methods/types.js';
import { measurerFor, SOFA } from '../rooms/seat-fixtures.js';

export const SIT_REQUEST: StreamRequestPlan = {
  prompt: 'a person walks calmly',
  duration: 6,
  phases: [{ prompt: 'a person turns around and sits down on a chair', startS: 2 }],
  targets: [
    { t: 3.2, until: 4, height: 0.55, revealS: 2 },
    { t: 4, until: 5.9, root: [0, 0.2], height: 0.55, heading: 0, revealS: 2 },
  ],
};

/** A context for methods, with a model that answers `clip` (or what `answer` makes of the request) and counts its calls. */
export function contextFor(
  rig: PoseRig,
  physics: RoomPhysics,
  answer: (request: StreamRequestPlan, seed: number) => MotionClip,
  calls: Array<{ request: StreamRequestPlan; seed: number }> = [],
): MethodContext {
  const measurer = measurerFor(rig, physics);
  return {
    rig,
    dest: SOFA,
    legs: { thigh: 0.43, shin: 0.42, ankleHeight: 0.08 },
    hipHalfSpacing: 0.09,
    frame: { origin: { x: 0, z: 0, yaw: 0 }, scale: 1 },
    baseRequest: SIT_REQUEST,
    sitStartS: 2,
    seed: 1,
    colliders: physics,
    limits: { apply: () => undefined },
    measure: () => measurer.measure(),
    generate: (request, seed) => {
      calls.push({ request, seed });
      return Promise.resolve(answer(request, seed));
    },
    generateContinuation: (_base, request, seed) => {
      calls.push({ request, seed });
      return Promise.resolve(answer(request, seed));
    },
    timed: (fn) => fn(),
  };
}

/** A motion of `frames` identical poses. */
export function holdMotion(pose: Pose, frames = 150, request = SIT_REQUEST): MotionClip {
  return {
    poses: Array.from({ length: frames }, () => pose),
    tracks: { frames, bones: {}, hips: [] },
    stream: { chunks: [], session: 's-1', requestMs: 1 },
    request,
  };
}
