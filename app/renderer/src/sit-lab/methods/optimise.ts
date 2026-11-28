/**
 * Method 7: the app's seat pose solve (rooms/seat-pose-solve.ts) on the pose the motion ends in, with its
 * change blended in over the descent. The same solve the app runs for every sit; here its weights and the
 * blend can be varied. The app's own pipeline ("baseline") applies it automatically.
 */
import { quatMultiply, smoothstep, type Pose, type Quat } from '../../rooms/pose-math.js';
import {
  SEAT_POSE_DEFAULTS,
  seatTurn,
  solveSeatPose,
  type SeatPoseSolution,
} from '../../rooms/seat-pose-solve.js';
import { numberParam, type Corrector, type Method } from './types.js';

function turnedBy(base: Pose, solution: SeatPoseSolution, weight: number): Pose {
  const bones: Record<string, Quat> = { ...base.bones };
  for (const [name, q] of Object.entries(base.bones)) {
    const turn = seatTurn(solution, name, weight);
    if (turn) bones[name] = quatMultiply(turn, q);
  }
  return { bones, hips: base.hips };
}

export const poseOptimise: Method = {
  id: 'poseOptimise',
  label: 'Pose optimisation',
  params: [
    {
      name: 'shapeWeight',
      doc: 'Cost per squared radian of joint change (the shape term).',
      default: SEAT_POSE_DEFAULTS.shapeWeight,
      min: 0.1,
      max: 20,
    },
    {
      name: 'shiftWeight',
      doc: 'Cost per squared metre of body shift; higher prefers bending to moving.',
      default: SEAT_POSE_DEFAULTS.shiftWeight,
      min: 0,
      max: 50,
    },
    {
      name: 'iterations',
      doc: 'Sweeps of the search over all variables.',
      default: SEAT_POSE_DEFAULTS.iterations,
      min: 5,
      max: 200,
    },
    {
      name: 'blendStartS',
      doc: 'Seconds after the sit phase starts before the change begins to blend in.',
      default: 0.6,
      min: 0,
      max: 3,
    },
    {
      name: 'blendS',
      doc: 'Seconds the change takes to blend in fully.',
      default: 1.2,
      min: 0.2,
      max: 3,
    },
  ],
  correct(ctx, motion, params): Corrector {
    const end = motion.poses[motion.poses.length - 1];
    if (!end) throw new Error('The motion has no frames.');
    const solved = ctx.timed(() =>
      solveSeatPose({
        rig: ctx.rig,
        dest: ctx.dest,
        measure: ctx.measure,
        limits: ctx.limits,
        endPose: end,
        options: {
          shapeWeight: numberParam(params, 'shapeWeight'),
          shiftWeight: numberParam(params, 'shiftWeight'),
          iterations: numberParam(params, 'iterations'),
        },
      }),
    );
    const start = ctx.sitStartS + numberParam(params, 'blendStartS');
    const blend = numberParam(params, 'blendS');
    return {
      appPipeline: false,
      report: {
        solveMs: solved.report.ms,
        bodyMove: solved.report.bodyMove,
        furniturePen: solved.report.residual.furniturePen,
      },
      frame: (index, timeS) => {
        const weight = smoothstep((timeS - start) / blend);
        const raw = motion.poses[Math.min(index, motion.poses.length - 1)];
        if (!raw) return;
        ctx.rig.writePose(turnedBy(raw, solved, weight));
        const { shift } = solved;
        ctx.rig.placeRoot([shift[0] * weight, shift[1] * weight, shift[2] * weight]);
      },
    };
  },
};
