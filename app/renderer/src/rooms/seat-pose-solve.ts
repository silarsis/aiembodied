/**
 * The seat pose solve: lands a sit. The motion model knows nothing of the seat, so the pose it ends a sit in
 * sinks the pelvis and folds the shins into the seat base. This finds the smallest change to that pose (joint
 * rotations, weighted by how much each shows, plus a shift of the whole body) that is free of furniture
 * penetration, rests the buttocks on the seat surface, hangs the shins and feet in front of the seat's front edge,
 * puts the soles flat on the floor and keeps the elbows and knees inside tight hinge limits and the app's joint
 * limits. A pattern search over about 20 joints, no gradients; it runs once per sit, on the pose the motion ends in.
 * Where the seat is, how high, and where the knees and feet go all come from `Destination`, so it holds for any seat.
 */
import { hingeExcessDeg } from './hinge-limits.js';
import {
  quatMultiply,
  rotationVectorToQuat,
  type Pose,
  type Quat,
  type Vec3,
} from './pose-math.js';
import type { PoseRig } from './pose-rig.js';
import type { Destination } from './seat-destination.js';
import type { FrameMeasure } from './seat-measure.js';

/** Joints the search may turn, with how much a change of each counts against the pose's shape. */
const JOINTS: ReadonlyArray<readonly [string, number]> = [
  ['hips', 1],
  ['spine', 1],
  ['chest', 1],
  ['neck', 0.5],
  ['leftShoulder', 0.5],
  ['rightShoulder', 0.5],
  ['leftUpperArm', 1],
  ['rightUpperArm', 1],
  ['leftLowerArm', 1],
  ['rightLowerArm', 1],
  ['leftUpperLeg', 1],
  ['rightUpperLeg', 1],
  ['leftLowerLeg', 1],
  ['rightLowerLeg', 1],
  ['leftFoot', 0.5],
  ['rightFoot', 0.5],
];

export interface SeatPoseOptions {
  /** Cost per squared radian of joint change (the shape term). */
  shapeWeight: number;
  /** Cost per squared metre of body shift; higher prefers bending to moving. */
  shiftWeight: number;
  /** Sweeps of the search over all variables. */
  iterations: number;
}

export const SEAT_POSE_DEFAULTS: Readonly<SeatPoseOptions> = {
  shapeWeight: 1,
  shiftWeight: 3,
  iterations: 12,
};

/** The variables of the legs and hips, then of the body shift: where the search starts. */
const CORE_JOINTS = new Set([
  'hips',
  'spine',
  'leftUpperLeg',
  'rightUpperLeg',
  'leftLowerLeg',
  'rightLowerLeg',
  'leftFoot',
  'rightFoot',
]);
const VARIABLES = JOINTS.length * 3 + 3;
const ALL_INDICES: readonly number[] = Array.from({ length: VARIABLES }, (_, i) => i);
const CORE_INDICES: readonly number[] = ALL_INDICES.filter(
  (i) => i >= JOINTS.length * 3 || CORE_JOINTS.has(JOINTS[Math.floor(i / 3)]?.[0] ?? ''),
);
/** A step that helps is repeated at most this many times in a row. */
const MAX_REPEATS = 8;

const PENALTY = 2000;
/** Slack that counts as clear: a millimetre or two of overlap or gap is not worth bending the pose for. */
const SLACK = 0.002;
/** The pelvis may be this far from the sit point (metres) before it costs anything. */
const PELVIS_SLACK = 0.02;
/** The ankles must be this far (metres) past the seat's front edge. */
const FEET_PAST_EDGE = 0.02;
/** The calves must clear the seat base by this much (metres) beyond their own radius. */
const CALF_CLEARANCE = 0.01;
const ROTATION_STEP = 0.06;
const SHIFT_STEP = 0.02;
const MIN_STEP_FRACTION = 0.06;
/** A sweep that lowers the cost by less than this counts as no progress. */
const COST_EPSILON = 2e-3;
/** What is still missed is good enough when it is no more than a single 8 mm error. */
const GOOD_ENOUGH = 0.008 ** 2;
/** A joint that changed by less than this (degrees) is left out of the report. */
const REPORT_MIN_DEG = 0.5;
const RAD_TO_DEG = 180 / Math.PI;

/** What is left of each aim at the solved pose (metres unless noted). */
interface SeatPoseResidual {
  furniturePen: number;
  selfPen: number;
  seatGap: number;
  pelvisToSit: number;
  /** The soles' height above the floor, the worse foot. */
  sole: number;
  calfClearance: number;
  /** Metres the nearer ankle is short of the front edge (0 when it is past it). */
  feetShort: number;
  /** Degrees past the tight hinge limits (0 inside them). */
  hingeExcessDeg: number;
}

interface SeatPoseReport {
  ms: number;
  sweeps: number;
  evaluations: number;
  /** Length of the body shift, metres. */
  bodyMove: number;
  /** Weighted mean of the joint changes, degrees (the shape change). */
  meanChangeDeg: number;
  /** Joints that changed by more than half a degree, with how many degrees. */
  jointChangeDeg: Record<string, number>;
  residual: SeatPoseResidual;
}

export interface SeatPoseSolution {
  /** A rotation vector (radians) per joint, turned on top of the joint's own rotation. */
  turns: ReadonlyMap<string, Vec3>;
  /** The body shift in the world, metres. */
  shift: Vec3;
  report: SeatPoseReport;
}

export interface SeatPoseInput {
  /** The avatar. Its bones and root are moved while searching and put back before the solve returns. */
  rig: PoseRig;
  dest: Destination;
  /** Measures the avatar as the rig now stands (see `FrameMeasurer`). */
  measure: () => FrameMeasure;
  /** The app's joint limits, applied to every candidate so the solved pose is one the app would show. */
  limits: { apply(): void };
  /** The pose the motion ends in. */
  endPose: Pose;
  options?: Partial<SeatPoseOptions>;
}

/** The turn of one joint, as a rotation from the joint's own rotation, scaled by `weight` (0 none, 1 all). */
export function seatTurn(solution: SeatPoseSolution, bone: string, weight: number): Quat | null {
  const turn = solution.turns.get(bone);
  if (!turn) return null;
  return rotationVectorToQuat([turn[0] * weight, turn[1] * weight, turn[2] * weight]);
}

function turnedPose(base: Pose, variables: readonly number[]): Pose {
  const bones: Record<string, Quat> = { ...base.bones };
  JOINTS.forEach(([name], i) => {
    const q = base.bones[name];
    if (!q) return;
    const turn = rotationVectorToQuat([
      variables[i * 3] ?? 0,
      variables[i * 3 + 1] ?? 0,
      variables[i * 3 + 2] ?? 0,
    ]);
    bones[name] = quatMultiply(turn, q);
  });
  return { bones, hips: base.hips };
}

function shiftOf(variables: readonly number[]): Vec3 {
  const at = JOINTS.length * 3;
  return [variables[at] ?? 0, variables[at + 1] ?? 0, variables[at + 2] ?? 0];
}

const over = (value: number, limit: number): number => Math.max(0, value - limit);

export function solveSeatPose(input: SeatPoseInput): SeatPoseSolution {
  const { rig, dest, measure, limits, endPose } = input;
  const weights = { ...SEAT_POSE_DEFAULTS, ...input.options };
  const began = performance.now();
  const saved = rig.readPose();
  rig.captureBase();
  let evaluations = 0;

  const place = (variables: readonly number[]): { pose: Pose; measured: FrameMeasure } => {
    const pose = turnedPose(endPose, variables);
    rig.writePose(pose);
    limits.apply();
    rig.placeRoot(shiftOf(variables));
    evaluations += 1;
    return { pose, measured: measure() };
  };

  const residualOf = (m: FrameMeasure, pose: Pose): SeatPoseResidual => ({
    furniturePen: m.furniturePen,
    selfPen: m.selfPen,
    seatGap: m.seatGap,
    pelvisToSit: m.pelvisToSit,
    sole: Math.max(Math.abs(m.sole[0]), Math.abs(m.sole[1])),
    calfClearance: m.calfClearance,
    feetShort: Math.max(0, dest.frontEdge + FEET_PAST_EDGE - Math.min(...m.ankleAlong)),
    hingeExcessDeg: Math.max(0, hingeExcessDeg(pose)),
  });

  /** The cost of a candidate, and how much of it is the aims being missed (0 when every aim is met). */
  const evaluate = (variables: readonly number[]): { cost: number; missed: number } => {
    const { pose, measured: m } = place(variables);
    let shape = 0;
    JOINTS.forEach(([, weight], i) => {
      const a = variables[i * 3] ?? 0;
      const b = variables[i * 3 + 1] ?? 0;
      const c = variables[i * 3 + 2] ?? 0;
      shape += weights.shapeWeight * weight * (a * a + b * b + c * c);
    });
    const [sx, sy, sz] = shiftOf(variables);
    shape += weights.shiftWeight * (sx * sx + sy * sy + sz * sz);
    const r = residualOf(m, pose);
    const missed =
      over(r.furniturePen, SLACK) ** 2 +
      over(r.selfPen, SLACK) ** 2 +
      over(Math.abs(r.seatGap), SLACK) ** 2 +
      over(r.pelvisToSit, PELVIS_SLACK) ** 2 +
      over(Math.abs(m.sole[0]), SLACK) ** 2 +
      over(Math.abs(m.sole[1]), SLACK) ** 2 +
      r.feetShort ** 2 +
      over(CALF_CLEARANCE - r.calfClearance, 0) ** 2 +
      ((r.hingeExcessDeg * Math.PI) / 180) ** 2;
    return { cost: shape + PENALTY * missed, missed };
  };

  let sweeps = 0;
  /** Pattern search over `indices` from `start`: a step that helps is repeated while it keeps helping. */
  const search = (
    start: number[],
    indices: readonly number[],
  ): { best: number[]; missed: number } => {
    let best = start;
    let current = evaluate(best);
    let fraction = 1;
    for (let sweep = 0; sweep < weights.iterations && fraction > MIN_STEP_FRACTION; sweep += 1) {
      sweeps += 1;
      const sweepStart = current.cost;
      for (const i of indices) {
        const step = (i < JOINTS.length * 3 ? ROTATION_STEP : SHIFT_STEP) * fraction;
        for (const sign of [1, -1]) {
          let moved = 0;
          for (; moved < MAX_REPEATS; moved += 1) {
            const trial = [...best];
            trial[i] = (trial[i] ?? 0) + sign * step;
            const next = evaluate(trial);
            if (next.cost >= current.cost - 1e-12) break;
            best = trial;
            current = next;
          }
          if (moved > 0) break;
        }
      }
      if (sweepStart - current.cost < COST_EPSILON) {
        if (current.missed <= GOOD_ENOUGH) break;
        fraction /= 2;
      }
    }
    return { best, missed: current.missed };
  };

  try {
    // The legs, hips and the body shift first; the rest of the body only joins in if something is still wrong.
    // Starts from the pose with its body lowered or raised onto the seat, which is what the plain seat fit would do.
    const start = new Array<number>(VARIABLES).fill(0);
    start[VARIABLES - 2] = -place(start).measured.seatGap;
    const core = search(start, CORE_INDICES);
    const best = core.missed <= GOOD_ENOUGH ? core.best : search(core.best, ALL_INDICES).best;
    const final = place(best);
    const residual = residualOf(final.measured, final.pose);
    const turns = new Map<string, Vec3>();
    const jointChangeDeg: Record<string, number> = {};
    let weighted = 0;
    let weightSum = 0;
    JOINTS.forEach(([name, weight], i) => {
      const turn: Vec3 = [best[i * 3] ?? 0, best[i * 3 + 1] ?? 0, best[i * 3 + 2] ?? 0];
      turns.set(name, turn);
      const degrees = Math.hypot(turn[0], turn[1], turn[2]) * RAD_TO_DEG;
      weighted += weight * degrees;
      weightSum += weight;
      if (degrees > REPORT_MIN_DEG) jointChangeDeg[name] = degrees;
    });
    const shift = shiftOf(best);
    return {
      turns,
      shift,
      report: {
        ms: performance.now() - began,
        sweeps,
        evaluations,
        bodyMove: Math.hypot(shift[0], shift[1], shift[2]),
        meanChangeDeg: weighted / weightSum,
        jointChangeDeg,
        residual,
      },
    };
  } finally {
    rig.writePose(saved);
    rig.placeRoot([0, 0, 0]);
  }
}
