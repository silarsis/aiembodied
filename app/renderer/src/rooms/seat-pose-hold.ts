/**
 * A solved seated pose in place on the avatar (see seat-pose-solve.ts). The animation keeps writing the pose the
 * motion model made; this puts the solve's joint turns on top of it each frame and moves the root by the solve's
 * shift. The change blends in over `BLEND_SECONDS`, stays while the avatar is seated, and fades out once
 * released (the avatar is standing up). It replaces the seat fit's height easing and the contact solver's
 * root shift for the sitting body.
 */
import * as THREE from 'three';
import { smoothstep, type Vec3 } from './pose-math.js';
import { seatTurn, type SeatPoseSolution } from './seat-pose-solve.js';

/** Seconds the change takes to blend in fully, counted from when the pose is set. */
const BLEND_SECONDS = 1.2;
/** Easing rate of the fade after release, 1/seconds (gone in about half a second). */
const FADE_RATE = 7;
/** The fade is finished when the pose is this close to the animated one. */
const FADE_EPSILON = 0.002;

interface HeldBone {
  readonly name: string;
  readonly bone: THREE.Object3D;
  /** The rotation the animation gave the bone, which the turn is added to. */
  readonly anim: THREE.Quaternion;
  /** What was written last frame, to tell a rewritten bone from one still holding it. */
  readonly written: THREE.Quaternion;
  hasWritten: boolean;
}

const TURN = new THREE.Quaternion();

export class SeatPoseHold {
  private readonly bones: HeldBone[] = [];
  private elapsed = 0;
  private fade = 1;
  private released = false;
  /** The root shift added so far by this hold, including what it took over (metres). */
  private applied: THREE.Vector3;
  private weight = 0;

  /**
   * `humanoid` gives the bones the turns act on. `takenOver` is the vertical and sideways offset the seat fit and
   * the contact solver had put on the root before this hold took over (see `ContactBody.handOverShift`); it is
   * kept for as long as the hold lasts and given back when it fades.
   */
  constructor(
    private readonly solution: SeatPoseSolution,
    humanoid: { getNormalizedBoneNode(name: string): THREE.Object3D | null | undefined },
    private readonly takenOver: Vec3,
  ) {
    for (const name of solution.turns.keys()) {
      const bone = humanoid.getNormalizedBoneNode(name);
      if (!bone) continue;
      this.bones.push({
        name,
        bone,
        anim: bone.quaternion.clone(),
        written: new THREE.Quaternion(),
        hasWritten: false,
      });
    }
    this.applied = new THREE.Vector3(...takenOver);
  }

  /** True once released and faded out: the hold has nothing left to do. */
  get finished(): boolean {
    return this.released && this.fade === 0;
  }

  /** True from release on: the avatar is leaving the seat. */
  get releasing(): boolean {
    return this.released;
  }

  /** The avatar stands up: the change fades out instead of vanishing. */
  release(): void {
    this.released = true;
  }

  /**
   * Writes the turned pose and moves the root. Call each frame after the animation mixer and before anything
   * that reads the pose (the contact solver, the joint limits).
   */
  apply(scene: THREE.Object3D, deltaSeconds: number): void {
    const dt = Math.max(0, deltaSeconds);
    this.elapsed += dt;
    if (this.released) {
      this.fade *= Math.exp(-FADE_RATE * dt);
      if (this.fade < FADE_EPSILON) this.fade = 0;
    }
    this.weight = smoothstep(this.elapsed / BLEND_SECONDS);
    const level = this.weight * this.fade;
    for (const held of this.bones) {
      // A bone the animation rewrote holds the new animated pose; one it left alone still holds our write.
      if (!(held.hasWritten && held.bone.quaternion.equals(held.written))) {
        held.anim.copy(held.bone.quaternion);
      }
      const turn = seatTurn(this.solution, held.name, level);
      if (!turn) continue;
      TURN.set(turn[0], turn[1], turn[2], turn[3]);
      held.bone.quaternion.copy(held.anim).premultiply(TURN);
      held.written.copy(held.bone.quaternion);
      held.hasWritten = true;
    }
    const { shift } = this.solution;
    const wanted: Vec3 = [
      this.fade * (this.takenOver[0] + this.weight * shift[0]),
      this.fade * (this.takenOver[1] + this.weight * shift[1]),
      this.fade * (this.takenOver[2] + this.weight * shift[2]),
    ];
    scene.position.x += wanted[0] - this.applied.x;
    scene.position.y += wanted[1] - this.applied.y;
    scene.position.z += wanted[2] - this.applied.z;
    this.applied.set(wanted[0], wanted[1], wanted[2]);
    scene.updateWorldMatrix(true, true);
  }

  /** For the motion trace: the solve's result and how far it is blended in now. */
  traceSnapshot(): Record<string, unknown> {
    const { report } = this.solution;
    const r3 = (value: number) => Math.round(value * 1000) / 1000;
    return {
      weight: r3(this.weight * this.fade),
      releasing: this.released,
      solveMs: Math.round(report.ms * 10) / 10,
      sweeps: report.sweeps,
      bodyMoveM: r3(report.bodyMove),
      shiftM: this.solution.shift.map(r3),
      meanChangeDeg: Math.round(report.meanChangeDeg * 10) / 10,
      jointChangeDeg: Object.fromEntries(
        Object.entries(report.jointChangeDeg).map(([name, deg]) => [
          name,
          Math.round(deg * 10) / 10,
        ]),
      ),
      residual: Object.fromEntries(
        Object.entries(report.residual).map(([name, value]) => [name, r3(value)]),
      ),
    };
  }
}
