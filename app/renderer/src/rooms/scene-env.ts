import * as THREE from 'three';
import type { Vec3 } from '../../../main/src/shared/rooms/types.js';
import { GripPose, type Side } from './grip-pose.js';
import type { Hand, PlanWorld, RestLegLengths, StreamEvent } from './scene-actions.js';
import type { ContactReport, SceneEnv } from './scene-executor.js';
import type { RootPose } from './scene-frames.js';
import type { RoomStage } from './room-stage.js';
import type { RoomOccupancy } from './room-occupancy.js';
import { JointLimits } from '../avatar/joint-limits.js';
import { ContactBody, type ContactMiss } from './contact-body.js';
import { measureRestLegLengths } from './leg-lengths.js';
import { isMotionTraceEnabled, round, trace } from './motion-trace.js';
import type { Pose } from './pose-math.js';
import { PoseRig } from './pose-rig.js';
import { destinationFor } from './seat-destination.js';
import { easeOffset, seatOffsetTarget, seatedContactY } from './seat-fit.js';
import { FrameMeasurer, restSelfOverlaps, type RestOverlaps } from './seat-measure.js';
import { SeatPoseHold } from './seat-pose-hold.js';
import { solveSeatPose } from './seat-pose-solve.js';

/** The parts of the loaded avatar that scene actions need. */
export interface AvatarRig {
  /** The VRM scene root: its x/z, yaw and scale are the avatar's root pose. */
  scene: THREE.Object3D;
  /** The scene's yaw before it was placed in the room (a VRM 0.x model is turned half a circle). */
  baseRotationY: number;
  humanoid: { getNormalizedBoneNode(name: string): THREE.Object3D | null | undefined };
  /** Standing pelvis height in the avatar's own metres. */
  restHipsHeight: number;
  /** A VRM 0.x model, whose normalised bones keep that format's mirrored axes (see `JointLimits`). */
  vrm0: boolean;
}

/** What the seat pose solve needs of one avatar, measured while it stands (see `RoomSceneEnv.approachSeat`). */
interface SeatSolver {
  rig: AvatarRig;
  poseRig: PoseRig;
  limits: JointLimits;
  /** How much each checked pair of body parts overlaps in the avatar's standing pose. */
  restOverlaps: RestOverlaps;
}

export interface SceneEnvHost {
  stage(): RoomStage | null;
  rig(): AvatarRig | null;
  /** Width over height of the room view. */
  aspect?(): number;
  /**
   * The room's occupancy while there is more than one avatar in it; null or absent when this avatar is
   * alone, which keeps planning exactly as it is for a single avatar.
   */
  occupancy?(): RoomOccupancy | null;
  /** This avatar's id in the occupancy (default 'echo'). */
  avatarId?: string;
}

interface Carried {
  hand: Hand;
  /** Where the object was picked up from, so it can be put back. */
  origin: Vec3;
  yaw: number;
  /** Where the object's node is easing to in the hand bone's space, so its grab point sits in the palm. */
  snap?: THREE.Vector3;
}

const FALLBACK_HIPS_HEIGHT = 0.95;
/** The palm centre is this fraction of the way from the hand bone to the middle finger's knuckle. */
const PALM_FRACTION = 0.5;
/** Easing rate of the object into the palm, 1/seconds (settles in about 0.2 s). */
const GRIP_SNAP_RATE = 15;
/** The snap is finished when the node is closer than this to its place (metres). */
const GRIP_SNAP_EPSILON = 0.0005;
/** Contact snapshots go to the motion trace at this rate while something touches (seconds between lines). */
const TRACE_INTERVAL_S = 0.2;
const TMP_A = new THREE.Vector3();
const TMP_B = new THREE.Vector3();

function legsOf(rig: AvatarRig): { restLegLengths?: RestLegLengths } {
  const legs =
    rig.restHipsHeight > 0 ? measureRestLegLengths(rig.humanoid, rig.restHipsHeight) : null;
  return legs ? { restLegLengths: legs } : {};
}

/**
 * The real `SceneEnv`: the avatar's root, hands and grip, and the props of the active room. The
 * controller owns one and keeps it pointed at the current stage and avatar.
 */
export class RoomSceneEnv implements SceneEnv {
  private readonly carried = new Map<string, Carried>();
  private readonly grips = new Map<Side, GripPose>();
  private gripRig: AvatarRig | null = null;
  /** The object the avatar sits on while its sit clip is held; the fit below keeps the pelvis above it. */
  private seatId: string | null = null;
  /** True while the sit clip is still lowering the avatar onto `seatId`: the fit then only raises. */
  private seatApproaching = false;
  /** The vertical offset currently added to the avatar root's y by the seat fit (metres). */
  private seatOffset = 0;
  /** The solved landing of the current sit, once the motion's end pose is known; it replaces the seat fit. */
  private seatHold: SeatPoseHold | null = null;
  private seatSolver: SeatSolver | null = null;
  /** True while a motion stream is playing for this avatar. */
  private streamPlaying = false;
  private seatRig: AvatarRig | null = null;
  /** The limb contact solver of the current rig (see contact-body.ts). */
  private contact: ContactBody | null = null;
  private contactRig: AvatarRig | null = null;
  private contactOff: (() => void) | null = null;
  private readonly missListeners = new Set<(report: ContactReport) => void>();
  private traceClock = 0;
  private traceWasActive = false;
  private traceSeated: boolean | null = null;
  private carriedCache: string[] = [];
  private carriedDirty = false;

  constructor(private readonly host: SceneEnvHost) {}

  planWorld(): PlanWorld | null {
    const stage = this.host.stage();
    const rig = this.host.rig();
    if (!stage || !rig) return null;
    const occupancy = this.occupancyOf();
    const id = this.host.avatarId ?? 'echo';
    if (occupancy) occupancy.standing(id, { x: rig.scene.position.x, z: rig.scene.position.z });
    return {
      room: stage.room,
      hasNavigation: stage.hasNavigation,
      findPath: (from, to) => stage.findPath(from, to),
      closestWalkable: (p) => stage.closestWalkable(p),
      objectPosition: (id) => stage.objectPosition(id),
      seatSurfaceY: (objectId, x, z) => {
        const tag = stage.worldTag(objectId, 'sit');
        return tag ? stage.surfaceHeightAt(objectId, x, z, tag.position[1]) : null;
      },
      seatGeometry: (objectId) => stage.seatGeometry(objectId),
      frame: {
        origin: {
          x: rig.scene.position.x,
          z: rig.scene.position.z,
          yaw: rig.scene.rotation.y - rig.baseRotationY,
        },
        scale: rig.scene.scale.x || 1,
      },
      restHipsHeight: rig.restHipsHeight > 0 ? rig.restHipsHeight : FALLBACK_HIPS_HEIGHT,
      ...legsOf(rig),
      cameraAspect: this.host.aspect?.(),
      ...(occupancy ? { others: occupancy.others(id), occupancy: occupancy.forAvatar(id) } : {}),
    };
  }

  private occupancyOf(): RoomOccupancy | null {
    return this.host.occupancy?.() ?? null;
  }

  setRootPose(pose: RootPose): void {
    const rig = this.host.rig();
    if (!rig) return;
    rig.scene.position.x = pose.x;
    rig.scene.position.z = pose.z;
    rig.scene.rotation.y = rig.baseRotationY + pose.yaw;
    // The baked end pose's origin already includes the contact shift, so the shift is now where the avatar
    // stands; easing it out again would slide the avatar.
    this.contact?.forgetHorizontalShift();
    rig.scene.updateWorldMatrix(true, true);
    this.occupancyOf()?.standing(this.host.avatarId ?? 'echo', { x: pose.x, z: pose.z });
  }

  attach(objectId: string, hand: Hand): boolean {
    const stage = this.host.stage();
    const rig = this.host.rig();
    const node = stage?.objectNode(objectId);
    const bone = rig?.humanoid.getNormalizedBoneNode(`${hand}Hand`);
    if (!stage || !rig || !node || !bone || this.carried.has(objectId)) return false;
    const origin = stage.objectPosition(objectId) ?? [0, 0, 0];
    this.carried.set(objectId, { hand, origin, yaw: stage.objectYaw(objectId) });
    this.carriedDirty = true;
    rig.scene.updateWorldMatrix(true, true);
    bone.attach(node); // keeps its world transform, then follows the hand
    stage.setHeld(objectId, true);
    this.grip(rig, hand).setGripped(true);
    const entry = this.carried.get(objectId);
    const snap = entry ? this.palmSnap(stage, rig, bone, node, objectId, hand) : null;
    if (entry && snap) entry.snap = snap;
    return true;
  }

  /**
   * Where the carried node should sit, in the hand bone's space, to put its grab point (the `grab` tag, or
   * the middle of its bounding box) in the palm. Null when it already does.
   */
  private palmSnap(
    stage: RoomStage,
    rig: AvatarRig,
    bone: THREE.Object3D,
    node: THREE.Object3D,
    objectId: string,
    hand: Hand,
  ): THREE.Vector3 | null {
    const palm = bone.getWorldPosition(TMP_A);
    const knuckle = rig.humanoid.getNormalizedBoneNode(`${hand}MiddleProximal`);
    if (knuckle) {
      knuckle.updateWorldMatrix(true, false);
      palm.lerp(knuckle.getWorldPosition(TMP_B), PALM_FRACTION);
    }
    node.updateWorldMatrix(true, true);
    const tag = stage.room.objects.find((object) => object.id === objectId)?.tags?.grab;
    const grab = tag
      ? node.localToWorld(new THREE.Vector3(tag.position[0], tag.position[1], tag.position[2]))
      : new THREE.Box3().setFromObject(node).getCenter(new THREE.Vector3());
    const target = bone.worldToLocal(
      node.getWorldPosition(new THREE.Vector3()).add(palm.sub(grab)),
    );
    return target.distanceTo(node.position) < GRIP_SNAP_EPSILON ? null : target;
  }

  approachSeat(objectId: string): void {
    this.seatId = objectId;
    this.seatApproaching = true;
    this.prepareSeatSolver();
  }

  /**
   * Called once the pose a sit ends in is known (while the clip is still playing): solves how the body lands on
   * the seat and takes over from the seat fit and the contact solver's root shift.
   */
  setSeatEndPose(objectId: string, endPose: Pose): void {
    const rig = this.host.rig();
    const stage = this.host.stage();
    const world = this.planWorld();
    const tag = stage?.worldTag(objectId, 'sit');
    const solver = this.seatSolver;
    if (!rig || !stage || !world || !tag || !solver || solver.rig !== rig) {
      throw new Error(
        `cannot solve the seated pose on ${objectId}: the room or avatar is not ready`,
      );
    }
    const dest = destinationFor(world, objectId);
    const measurer = new FrameMeasurer(
      solver.poseRig,
      dest,
      {
        colliders: stage.collision,
        surfaceAt: (x, z) => stage.surfaceHeightAt(objectId, x, z, tag.position[1]),
      },
      world.restLegLengths ?? null,
      solver.restOverlaps,
    );
    // Aims at the pose the animation ends in, with the avatar's other bones as they stand now.
    const base = solver.poseRig.readPose();
    const solution = solveSeatPose({
      rig: solver.poseRig,
      dest,
      measure: () => measurer.measure(),
      limits: solver.limits,
      endPose: { bones: { ...base.bones, ...endPose.bones }, hips: endPose.hips },
    });
    // The seat fit's lift and the contact solver's shift are part of where the root stands: the hold keeps them.
    const shift = this.contact?.handOverShift() ?? [0, 0, 0];
    const taken: Vec3 = [shift[0], shift[1] + this.seatOffset, shift[2]];
    this.seatOffset = 0;
    this.seatHold = new SeatPoseHold(solution, rig.humanoid, taken);
    trace(this.host.avatarId ?? 'echo', 'seat-pose', () => ({
      seatId: objectId,
      ...this.seatPoseSnapshot(),
    }));
  }

  /** The solved landing of the current sit as the motion trace shows it, or null while there is none. */
  seatPoseSnapshot(): Record<string, unknown> | null {
    return this.seatHold?.traceSnapshot() ?? null;
  }

  /** Measures the avatar while it still stands, so the solve knows which body overlaps are its own shape. */
  private prepareSeatSolver(): void {
    const rig = this.host.rig();
    if (!rig || this.seatSolver?.rig === rig) return;
    const poseRig = new PoseRig(rig);
    this.seatSolver = {
      rig,
      poseRig,
      limits: new JointLimits(rig.humanoid, rig.vrm0),
      restOverlaps: restSelfOverlaps(poseRig.capsules()),
    };
  }

  setSeat(objectId: string): void {
    this.seatId = objectId;
    this.seatApproaching = false;
  }

  clearSeat(): void {
    this.seatId = null;
    this.seatApproaching = false;
    this.seatHold?.release();
  }

  /** A motion stream starts or ends for this avatar; the seated head settle only runs while none plays. */
  setStreamPlaying(playing: boolean): void {
    this.streamPlaying = playing;
  }

  detach(event: StreamEvent): void {
    const stage = this.host.stage();
    const rig = this.host.rig();
    const entry = this.carried.get(event.objectId);
    const node = stage?.objectNode(event.objectId);
    if (!stage || !node || !entry) return;
    const bone = rig?.humanoid.getNormalizedBoneNode(`${entry.hand}Hand`);
    let target: Vec3 = entry.origin;
    if (bone && event.surface) {
      bone.updateWorldMatrix(true, false);
      const p = bone.getWorldPosition(new THREE.Vector3());
      const [x, z] = event.surface.clamp(p.x, p.z);
      target = [x, event.surface.y, z];
    } else if (bone) {
      const p = bone.getWorldPosition(new THREE.Vector3());
      target = [p.x, 0, p.z];
    }
    const yaw = stage.objectYaw(event.objectId);
    this.putDown(stage, event.objectId, node, target, yaw, entry.hand);
  }

  releaseHeld(): void {
    const stage = this.host.stage();
    for (const [objectId, entry] of [...this.carried]) {
      const node = stage?.objectNode(objectId);
      if (stage && node) this.putDown(stage, objectId, node, entry.origin, entry.yaw, entry.hand);
      else this.carried.delete(objectId);
      this.carriedDirty = true;
    }
    for (const grip of this.grips.values()) grip.setGripped(false);
  }

  /** Advances the grip blend. Call once per frame after the animation mixer has run. */
  step(deltaSeconds: number): void {
    const rig = this.host.rig();
    const occupancy = this.occupancyOf();
    if (rig && occupancy)
      occupancy.standing(this.host.avatarId ?? 'echo', {
        x: rig.scene.position.x,
        z: rig.scene.position.z,
      });
    for (const grip of this.grips.values()) if (grip.active) grip.update(deltaSeconds);
    this.easeCarried(deltaSeconds);
    this.placeSeated(rig, deltaSeconds);
  }

  /**
   * Keeps the avatar's limbs out of furniture (see contact-body.ts). Call once per frame after the animation
   * mixer, `step` (grip and seat fit) and before the VRM's own update, for every avatar in the room.
   */
  solveContact(deltaSeconds: number): void {
    const rig = this.host.rig();
    const stage = this.host.stage();
    if (!rig) return;
    if (!stage) {
      // The room went away and the root was put back to its 2D place, lift included. Bones the 2D
      // mixer does not key would keep the collision-adjusted pose, so put their animated pose back.
      this.contact?.release();
      return;
    }
    let contact = this.contact;
    if (!contact || this.contactRig !== rig) {
      this.contactOff?.();
      contact?.dispose();
      contact = new ContactBody(rig.humanoid);
      const created = contact;
      this.contactOff = contact.onMissStart((miss) => {
        const report = this.reportOf(created, miss);
        if (report) for (const listener of [...this.missListeners]) listener(report);
      });
      this.contact = contact;
      this.contactRig = rig;
    }
    if (this.carriedDirty) {
      this.carriedCache = [...this.carried.keys()];
      this.carriedDirty = false;
    }
    // A solved seated pose already clears the furniture; the contact solver then only settles the head.
    const placed = this.seatHold !== null && !this.seatHold.releasing;
    contact.update(
      rig,
      placed ? null : stage.collision,
      deltaSeconds,
      this.carriedCache,
      stage.debugNavmesh ? stage.group : null,
      this.seatId,
      this.seated() && !this.streamPlaying,
    );
    if (isMotionTraceEnabled()) this.traceContact(rig, contact, deltaSeconds);
  }

  /** Motion trace: a contact snapshot at 5 Hz while a limb touches or the pelvis is lifted, and on every seated/standing change. */
  private traceContact(rig: AvatarRig, contact: ContactBody, deltaSeconds: number): void {
    const avatar = this.host.avatarId ?? 'echo';
    const seated = this.seated();
    const changed = this.traceSeated !== null && this.traceSeated !== seated;
    this.traceSeated = seated;
    const active = contact.isInContact();
    this.traceClock += deltaSeconds;
    // A contact that has just begun is written at once; after that every TRACE_INTERVAL_S.
    const due =
      changed || (active && (!this.traceWasActive || this.traceClock >= TRACE_INTERVAL_S));
    this.traceWasActive = active;
    if (!due) return;
    this.traceClock = 0;
    trace(avatar, 'contact', () =>
      this.contactSnapshot(rig, contact, changed ? 'seat-change' : 'sample'),
    );
  }

  private contactSnapshot(
    rig: AvatarRig,
    contact: ContactBody,
    reason: string,
  ): Record<string, unknown> {
    rig.scene.updateWorldMatrix(true, true);
    const r3 = (value: number) => round(value, 3);
    const hips = rig.humanoid.getNormalizedBoneNode('hips');
    const hipsAt = hips ? hips.getWorldPosition(new THREE.Vector3()) : null;
    const euler = new THREE.Euler();
    const quaternion = new THREE.Quaternion();
    const deg = (radians: number) => round((radians * 180) / Math.PI, 1);
    const rotationOf = (name: string) => {
      const bone = rig.humanoid.getNormalizedBoneNode(name);
      if (!bone) return null;
      bone.getWorldQuaternion(quaternion);
      euler.setFromQuaternion(quaternion, 'YXZ');
      const local = new THREE.Euler().setFromQuaternion(bone.quaternion, 'YXZ');
      return {
        worldYawPitchRollDeg: [deg(euler.y), deg(euler.x), deg(euler.z)],
        localYawPitchRollDeg: [deg(local.y), deg(local.x), deg(local.z)],
      };
    };
    return {
      reason,
      seated: this.seated(),
      seatId: this.seatId,
      hips: hipsAt ? [r3(hipsAt.x), r3(hipsAt.y), r3(hipsAt.z)] : null,
      rootY: r3(rig.scene.position.y),
      root: [r3(rig.scene.position.x), r3(rig.scene.position.z)],
      yawDeg: deg(rig.scene.rotation.y - rig.baseRotationY),
      seatFitOffset: r3(this.seatOffset),
      seatPose: this.seatPoseSnapshot(),
      ...contact.traceSnapshot(),
      head: rotationOf('head'),
      neck: rotationOf('neck'),
      // Which system last wrote the head bone (animation mixer, pose blend, look-at, contact solver) is not recorded; the angles above are what the bone held after the solver.
      headWriter: 'unknown',
    };
  }

  /** Forgets the contact body shift (the root was put somewhere else, e.g. at another room's home). */
  resetContactLift(): void {
    this.contact?.resetLift();
  }

  /** The solver of the current rig (null before its first frame); its misses are for the scene planner. */
  get contactBody(): ContactBody | null {
    return this.contact;
  }

  /** Limb ends missing their animated place now, with where they are (see SceneEnv). */
  contactMisses(): ContactReport[] {
    const contact = this.contact;
    if (!contact) return [];
    return contact.misses().flatMap((miss) => this.reportOf(contact, miss) ?? []);
  }

  onContactMiss(listener: (report: ContactReport) => void): () => void {
    this.missListeners.add(listener);
    return () => this.missListeners.delete(listener);
  }

  hipsPosition(): Vec3 | null {
    const rig = this.host.rig();
    const hips = rig?.humanoid.getNormalizedBoneNode('hips');
    if (!rig || !hips) return null;
    rig.scene.updateWorldMatrix(true, true);
    const p = hips.getWorldPosition(TMP_A);
    return [p.x, p.y, p.z];
  }

  private reportOf(contact: ContactBody, miss: ContactMiss): ContactReport | null {
    const at = contact.endPositions(miss.end);
    return at ? { ...miss, actual: at.actual, animated: at.animated } : null;
  }

  /** Drops the contact solver (the avatar left or the room went away). */
  disposeContact(): void {
    this.contactOff?.();
    this.contactOff = null;
    this.contact?.release();
    this.contact?.dispose();
    this.contact = null;
    this.contactRig = null;
  }

  /** Eases each freshly grabbed object into the palm. */
  private easeCarried(deltaSeconds: number): void {
    const stage = this.host.stage();
    for (const [objectId, entry] of this.carried) {
      const node = entry.snap ? stage?.objectNode(objectId) : undefined;
      if (!entry.snap || !node) continue;
      node.position.lerp(entry.snap, 1 - Math.exp(-GRIP_SNAP_RATE * Math.max(0, deltaSeconds)));
      if (node.position.distanceTo(entry.snap) < GRIP_SNAP_EPSILON) {
        node.position.copy(entry.snap);
        entry.snap = undefined;
      }
    }
  }

  private seated(): boolean {
    return this.seatId !== null && !this.seatApproaching;
  }

  /** The seated pose: the solved landing once there is one, otherwise the plain seat fit. */
  private placeSeated(rig: AvatarRig | null, deltaSeconds: number): void {
    if (this.seatRig !== rig) {
      this.seatRig = rig;
      this.seatOffset = 0;
      this.seatHold = null;
    }
    if (!rig) return;
    const hold = this.seatHold;
    if (!hold) {
      this.fitSeat(rig, deltaSeconds);
      return;
    }
    hold.apply(rig.scene, deltaSeconds);
    if (hold.finished) this.seatHold = null;
  }

  /**
   * While seated, lifts or lowers the avatar root so its lowest seated contact rests on the measured seat
   * surface under the pelvis (see seat-fit.ts); eases back to the plain floor when the seat is cleared. The
   * offset is applied to the root's y as a delta, so everything else (walking, standing up) sees the floor.
   */
  private fitSeat(rig: AvatarRig, deltaSeconds: number): void {
    let target = 0;
    if (this.seatId) {
      const stage = this.host.stage();
      const hips = rig.humanoid.getNormalizedBoneNode('hips');
      const tag = stage?.worldTag(this.seatId, 'sit');
      if (!stage || !hips || !tag) return;
      rig.scene.updateWorldMatrix(true, true);
      const p = hips.getWorldPosition(TMP_A);
      const surface = stage.surfaceHeightAt(this.seatId, p.x, p.z, tag.position[1]);
      if (surface === null) return;
      const contact = seatedContactY(p.y, rig.restHipsHeight, rig.scene.scale.x || 1);
      target = seatOffsetTarget(contact, surface, this.seatOffset);
      // While the clip is still sitting down, the motion model (which knows nothing of the seat) may carry
      // the hips below the cushion: the body is held up on the surface at once, never lowered onto it.
      if (this.seatApproaching) target = Math.max(0, target);
    } else if (this.seatOffset === 0) {
      return;
    }
    const raiseNow = this.seatApproaching && target > this.seatOffset;
    const next = raiseNow ? target : easeOffset(this.seatOffset, target, deltaSeconds);
    if (next === this.seatOffset) return;
    rig.scene.position.y += next - this.seatOffset;
    this.seatOffset = next;
    rig.scene.updateWorldMatrix(true, true);
  }

  get carriedIds(): string[] {
    return [...this.carried.keys()];
  }

  private putDown(
    stage: RoomStage,
    objectId: string,
    node: THREE.Object3D,
    origin: Vec3,
    yaw: number,
    hand: Hand,
  ): void {
    stage.propParent.add(node); // the physics sync and placeObject set its pose in room space
    stage.placeObject(objectId, origin, yaw);
    this.carried.delete(objectId);
    this.carriedDirty = true;
    this.grips.get(hand)?.setGripped(false);
  }

  private grip(rig: AvatarRig, hand: Hand): GripPose {
    if (this.gripRig !== rig) {
      this.grips.clear();
      this.gripRig = rig;
    }
    let grip = this.grips.get(hand);
    if (!grip) {
      grip = new GripPose(rig.humanoid, hand);
      this.grips.set(hand, grip);
    }
    return grip;
  }
}
