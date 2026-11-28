import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../../src/rooms/pose-math.js';
import { SeatPoseHold } from '../../src/rooms/seat-pose-hold.js';
import type { SeatPoseSolution } from '../../src/rooms/seat-pose-solve.js';

const DT = 1 / 60;

function solution(turn: Vec3, shift: Vec3): SeatPoseSolution {
  return {
    turns: new Map([['leftUpperLeg', turn]]),
    shift,
    report: {
      ms: 12.34,
      sweeps: 3,
      evaluations: 100,
      bodyMove: Math.hypot(...shift),
      meanChangeDeg: 2.5,
      jointChangeDeg: { leftUpperLeg: 10 },
      residual: {
        furniturePen: 0.01,
        selfPen: 0,
        seatGap: 0,
        pelvisToSit: 0,
        sole: 0,
        calfClearance: 0.02,
        feetShort: 0,
        hingeExcessDeg: 0,
      },
    },
  };
}

function setup() {
  const scene = new THREE.Group();
  const leg = new THREE.Object3D();
  scene.add(leg);
  const humanoid = {
    getNormalizedBoneNode: (name: string) => (name === 'leftUpperLeg' ? leg : null),
  };
  // The animation writes the same pose every frame, as a held clip does.
  const animated = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -1);
  const frame = (hold: SeatPoseHold, dt = DT) => {
    leg.quaternion.copy(animated);
    hold.apply(scene, dt);
  };
  return { scene, leg, humanoid, animated, frame };
}

describe('seat pose hold', () => {
  it('blends the turn and the shift in over the blend time and then stays put', () => {
    const { scene, leg, humanoid, animated, frame } = setup();
    const hold = new SeatPoseHold(solution([0.3, 0, 0], [0, 0.2, 0]), humanoid, [0, 0, 0]);
    frame(hold);
    expect(leg.quaternion.angleTo(animated)).toBeLessThan(0.01);
    expect(scene.position.y).toBeLessThan(0.01);
    for (let i = 0; i < 2 / DT; i += 1) frame(hold);
    expect(leg.quaternion.angleTo(animated)).toBeCloseTo(0.3, 6);
    expect(scene.position.y).toBeCloseTo(0.2, 6);
    // The animation rewrites the bone every frame: more frames do not pile the turn up.
    for (let i = 0; i < 300; i += 1) frame(hold);
    expect(leg.quaternion.angleTo(animated)).toBeCloseTo(0.3, 6);
    expect(scene.position.y).toBeCloseTo(0.2, 6);
  });

  it('keeps the offset it took over while seated and gives it back when it fades after release', () => {
    const { scene, leg, humanoid, animated, frame } = setup();
    scene.position.set(0.05, 0.1, 0);
    const hold = new SeatPoseHold(solution([0.3, 0, 0], [0, 0.2, 0]), humanoid, [0.05, 0.1, 0]);
    for (let i = 0; i < 120; i += 1) frame(hold);
    expect(scene.position.x).toBeCloseTo(0.05, 6);
    expect(scene.position.y).toBeCloseTo(0.3, 6);
    expect(hold.finished).toBe(false);
    hold.release();
    expect(hold.releasing).toBe(true);
    for (let i = 0; i < 180 && !hold.finished; i += 1) frame(hold);
    expect(hold.finished).toBe(true);
    expect(scene.position.toArray()).toEqual([0, 0, 0]);
    expect(leg.quaternion.angleTo(animated)).toBeLessThan(1e-6);
  });

  it('sums up for the motion trace', () => {
    const { humanoid, frame } = setup();
    const hold = new SeatPoseHold(solution([0.3, 0, 0], [0, 0.2, 0]), humanoid, [0, 0, 0]);
    for (let i = 0; i < 120; i += 1) frame(hold);
    expect(hold.traceSnapshot()).toMatchObject({
      weight: 1,
      solveMs: 12.3,
      bodyMoveM: 0.2,
      shiftM: [0, 0.2, 0],
      meanChangeDeg: 2.5,
      jointChangeDeg: { leftUpperLeg: 10 },
      residual: { furniturePen: 0.01, calfClearance: 0.02 },
    });
  });
});
