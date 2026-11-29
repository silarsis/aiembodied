import { describe, expect, it } from 'vitest';
import { JointLimits } from '../../src/avatar/joint-limits.js';
import { hingeExcessDeg } from '../../src/rooms/hinge-limits.js';
import { quatMultiply, type Pose } from '../../src/rooms/pose-math.js';
import type { PoseRig } from '../../src/rooms/pose-rig.js';
import { seatTurn, solveSeatPose, type SeatPoseSolution } from '../../src/rooms/seat-pose-solve.js';
import { buildStubAvatar, measurerFor, seatedPose, sofaPhysics, SOFA } from './seat-fixtures.js';

async function solveFor(hipsY: number, thigh = 90, knee = 90) {
  const { rig, humanoid } = buildStubAvatar();
  const physics = await sofaPhysics();
  const measurer = measurerFor(rig, physics);
  const end = seatedPose(rig, hipsY, thigh, knee);
  rig.writePose(end);
  rig.placeRoot([0, 0, 0]);
  const before = measurer.measure();
  const solution = solveSeatPose({
    rig,
    dest: SOFA,
    measure: () => measurer.measure(),
    limits: new JointLimits(humanoid, false),
    endPose: end,
  });
  return { rig, humanoid, measurer, end, before, solution };
}

/** The pose the solution makes of `end`, with the body shifted. */
function applied(rig: PoseRig, end: Pose, solution: SeatPoseSolution): void {
  const bones = { ...end.bones };
  for (const [name, q] of Object.entries(end.bones)) {
    const turn = seatTurn(solution, name, 1);
    if (turn) bones[name] = quatMultiply(turn, q);
  }
  rig.writePose({ bones, hips: end.hips });
  rig.placeRoot(solution.shift);
}

describe('seat pose solve', () => {
  it('lifts a body sunk into the sofa onto the cushion, shins in front of the seat and feet on the floor', async () => {
    const { rig, measurer, end, before, solution } = await solveFor(0.3);
    expect(before.furniturePen).toBeGreaterThan(0.1);
    expect(before.seatGap).toBeLessThan(-0.2);
    applied(rig, end, solution);
    const after = measurer.measure();
    expect(after.furniturePen).toBeLessThan(0.01);
    expect(Math.abs(after.seatGap)).toBeLessThan(0.02);
    expect(Math.abs(after.sole[0])).toBeLessThan(0.02);
    expect(Math.abs(after.sole[1])).toBeLessThan(0.02);
    expect(Math.min(...after.ankleAlong)).toBeGreaterThan(SOFA.frontEdge);
    expect(after.calfClearance).toBeGreaterThanOrEqual(0);
    expect(hingeExcessDeg({ bones: rig.readPose().bones, hips: end.hips })).toBeLessThan(1);
    expect(solution.report.residual.furniturePen).toBeCloseTo(after.furniturePen, 3);
  });

  it('moves the body up and bends little: the shape stays close to what the motion made', async () => {
    const { solution } = await solveFor(0.3);
    expect(solution.shift[1]).toBeGreaterThan(0.2);
    expect(solution.report.meanChangeDeg).toBeLessThan(8);
    expect(solution.report.bodyMove).toBeCloseTo(Math.hypot(...solution.shift), 9);
  });

  it('changes next to nothing when nothing collides', async () => {
    const { solution } = await solveFor(0.55);
    expect(solution.report.meanChangeDeg).toBeLessThan(1);
    expect(solution.report.bodyMove).toBeLessThan(0.05);
    expect(Math.max(0, ...Object.values(solution.report.jointChangeDeg))).toBeLessThan(3);
  });

  it('lowers a body floating over the seat onto it', async () => {
    const { solution } = await solveFor(0.7);
    expect(solution.shift[1]).toBeLessThan(-0.1);
    expect(solution.report.residual.seatGap).toBeCloseTo(0, 1);
  });

  it('puts the avatar back as it found it', async () => {
    const { rig, end, solution } = await solveFor(0.3);
    expect(solution.report.evaluations).toBeGreaterThan(10);
    expect(rig.readPose()).toEqual(end);
    expect(rig.scene.position.toArray()).toEqual([0, 0, 0]);
  });

  it('is repeatable: the same pose gives the same solution', async () => {
    const first = await solveFor(0.35, 100, 60);
    const second = await solveFor(0.35, 100, 60);
    expect(second.solution.shift).toEqual(first.solution.shift);
    expect([...second.solution.turns]).toEqual([...first.solution.turns]);
  });

  it('turns a joint by the scaled rotation, and nothing for a joint it does not touch', async () => {
    const { solution } = await solveFor(0.3);
    expect(seatTurn(solution, 'head', 1)).toBeNull();
    const half = seatTurn(solution, 'hips', 0.5);
    const full = seatTurn(solution, 'hips', 1);
    expect(half && full && Math.abs(half[3]) > Math.abs(full[3])).toBe(true);
  });
});
