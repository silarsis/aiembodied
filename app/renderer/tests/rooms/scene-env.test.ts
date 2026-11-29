import { beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { RoomStage } from '../../src/rooms/room-stage.js';
import { RoomOccupancy } from '../../src/rooms/room-occupancy.js';
import { RoomSceneEnv, type AvatarRig } from '../../src/rooms/scene-env.js';
import { surfaceSpec } from '../../src/rooms/scene-actions.js';
import { builtInRoom } from './fixtures.js';
import { buildStubAvatar, seatedPose } from './seat-fixtures.js';

function buildRig(
  baseRotationY = 0,
): AvatarRig & { hands: Record<'left' | 'right', THREE.Object3D> } {
  const scene = new THREE.Group();
  scene.rotation.y = baseRotationY;
  scene.scale.setScalar(1.25);
  const bones = new Map<string, THREE.Object3D>();
  const hands = { left: new THREE.Object3D(), right: new THREE.Object3D() };
  scene.add(hands.left, hands.right);
  bones.set('leftHand', hands.left);
  bones.set('rightHand', hands.right);
  return {
    scene,
    baseRotationY,
    restHipsHeight: 0.9,
    vrm0: false,
    humanoid: { getNormalizedBoneNode: (name) => bones.get(name) ?? null },
    hands,
  };
}

describe('RoomSceneEnv', () => {
  const room = builtInRoom('reading-room');
  let stage: RoomStage;
  let rig: ReturnType<typeof buildRig>;
  let env: RoomSceneEnv;

  beforeEach(async () => {
    stage = await RoomStage.create(room);
    rig = buildRig(Math.PI);
    env = new RoomSceneEnv({ stage: () => stage, rig: () => rig });
  });

  it('describes the avatar as a motion frame: root x/z, yaw without the model base rotation, and scale', () => {
    rig.scene.position.set(1, 0.1, -2);
    rig.scene.rotation.y = Math.PI + 0.5;
    const world = env.planWorld()!;
    expect(world.frame.origin.x).toBe(1);
    expect(world.frame.origin.z).toBe(-2);
    expect(world.frame.origin.yaw).toBeCloseTo(0.5, 9);
    expect(world.frame.scale).toBe(1.25);
    expect(world.restHipsHeight).toBe(0.9);
    expect(world.room.id).toBe(room.id);
  });

  it('leaves others and occupancy undefined while the avatar is alone', () => {
    const alone = new RoomSceneEnv({
      stage: () => stage,
      rig: () => rig,
      avatarId: 'echo',
      occupancy: () => null,
    });
    const world = alone.planWorld()!;
    expect(world.others).toBeUndefined();
    expect(world.occupancy).toBeUndefined();
    expect(env.planWorld()!.occupancy).toBeUndefined();
  });

  it('fills the other avatars and a bound occupancy handle when the room is shared', () => {
    const occupancy = new RoomOccupancy();
    occupancy.standing('sage', { x: 1, z: -1 });
    rig.scene.position.set(0, 0, -0.3);
    const shared = new RoomSceneEnv({
      stage: () => stage,
      rig: () => rig,
      avatarId: 'echo',
      occupancy: () => occupancy,
    });
    const world = shared.planWorld()!;
    expect(world.others).toEqual([{ id: 'sage', x: 1, z: -1 }]);
    expect(world.occupancy).toBeDefined();
    // Its own spot is recorded for the others, and kept up to date by root poses.
    expect(occupancy.others('sage')).toEqual([{ id: 'echo', x: 0, z: -0.3 }]);
    shared.setRootPose({ x: 2, z: 1, yaw: 0 });
    expect(occupancy.others('sage')).toEqual([{ id: 'echo', x: 2, z: 1 }]);
    world.occupancy!.claim('seat', 'sofa');
    expect(occupancy.holder('seat', 'sofa')).toBe('echo');
  });

  it('has no world without a room or an avatar', () => {
    expect(new RoomSceneEnv({ stage: () => null, rig: () => rig }).planWorld()).toBeNull();
    expect(new RoomSceneEnv({ stage: () => stage, rig: () => null }).planWorld()).toBeNull();
  });

  it('bakes a root pose: the scene moves to the point and turns, keeping the model base rotation', () => {
    env.setRootPose({ x: 2, z: 1, yaw: -1 });
    expect(rig.scene.position.x).toBe(2);
    expect(rig.scene.position.z).toBe(1);
    expect(rig.scene.rotation.y).toBeCloseTo(Math.PI - 1, 9);
    expect(env.planWorld()!.frame.origin.yaw).toBeCloseTo(-1, 9);
  });

  it('picks the mug up into the hand keeping its place in the world, and physics leaves it alone', () => {
    const mug = stage.objectNode('mug')!;
    const before = stage.objectPosition('mug')!;
    rig.hands.right.position.set(0.3, 0.9, 0.2);
    rig.scene.position.set(-0.2, 0, 0.4);
    rig.scene.updateWorldMatrix(true, true);
    expect(env.attach('mug', 'right')).toBe(true);
    expect(mug.parent).toBe(rig.hands.right);
    const after = stage.objectPosition('mug')!;
    for (let i = 0; i < 3; i += 1) expect(after[i]!).toBeCloseTo(before[i]!, 4);
    expect(env.carriedIds).toEqual(['mug']);

    // The hand moves: the mug follows by the same amount, and physics steps don't pull it back to the table.
    const handBefore = rig.hands.right.getWorldPosition(new THREE.Vector3());
    rig.hands.right.position.set(0.3, 1.2, 0.5);
    for (let i = 0; i < 30; i += 1) stage.step(1 / 60, rig.scene);
    const moved = stage.objectPosition('mug')!;
    const handAfter = rig.hands.right.getWorldPosition(new THREE.Vector3());
    expect(moved[1]).toBeGreaterThan(before[1]! + 0.1);
    expect(moved[0] - after[0]!).toBeCloseTo(handAfter.x - handBefore.x, 4);
    expect(moved[1] - after[1]!).toBeCloseTo(handAfter.y - handBefore.y, 4);
    expect(moved[2] - after[2]!).toBeCloseTo(handAfter.z - handBefore.z, 4);
    expect(mug.parent).toBe(rig.hands.right);
  });

  it('refuses to pick up what is missing or already carried', () => {
    expect(env.attach('nothing', 'left')).toBe(false);
    expect(env.attach('mug', 'left')).toBe(true);
    expect(env.attach('mug', 'right')).toBe(false);
  });

  it('puts the mug on a surface under the hand, clamped onto the top, and lets physics have it again', () => {
    const table = room.objects.find((o) => o.id === 'coffee-table')!;
    const surface = surfaceSpec(table)!;
    env.attach('mug', 'right');
    // The hand is well beyond the table's edge; the mug lands on the nearest part of the top.
    rig.scene.position.set(0, 0, 0);
    rig.scene.updateWorldMatrix(true, true);
    rig.hands.right.position.copy(
      rig.scene.worldToLocal(new THREE.Vector3(table.position[0] + 3, 0.6, table.position[2] + 3)),
    );
    rig.scene.updateWorldMatrix(true, true);
    env.detach({ t: 1.7, kind: 'detach', objectId: 'mug', hand: 'right', surface });
    const mug = stage.objectNode('mug')!;
    expect(mug.parent).toBe(stage.propParent);
    expect(env.carriedIds).toEqual([]);
    expect(mug.position.y).toBeCloseTo(0.42, 6);
    expect(mug.position.x).toBeCloseTo(table.position[0] + 0.5 - 0.15, 6);
    expect(mug.position.z).toBeCloseTo(table.position[2] + 0.3 - 0.15, 6);
    // Dynamic again: it settles on the table instead of floating or falling through.
    for (let i = 0; i < 120; i += 1) stage.step(1 / 60, rig.scene);
    const rest = stage.objectPosition('mug')!;
    expect(rest[1]).toBeGreaterThan(0.4);
    expect(rest[1]).toBeLessThan(0.45);
  });

  it('puts a carried object back where it was picked up when the room goes away', () => {
    const origin = stage.objectPosition('mug')!;
    rig.hands.left.position.set(1, 1, 1);
    rig.scene.updateWorldMatrix(true, true);
    env.attach('mug', 'left');
    rig.hands.left.position.set(2, 1.5, 0);
    env.releaseHeld();
    const mug = stage.objectNode('mug')!;
    expect(mug.parent).toBe(stage.propParent);
    expect(env.carriedIds).toEqual([]);
    expect(mug.position.x).toBeCloseTo(origin[0], 6);
    expect(mug.position.y).toBeCloseTo(origin[1], 6);
    expect(mug.position.z).toBeCloseTo(origin[2], 6);
  });

  it('closes the hand on a pick up and opens it on a put down', () => {
    const chain = (side: 'left' | 'right') => {
      const names = ['Index', 'Middle', 'Ring', 'Little']
        .flatMap((f) => ['Proximal', 'Intermediate', 'Distal'].map((j) => `${side}${f}${j}`))
        .concat(['Metacarpal', 'Proximal', 'Distal'].map((j) => `${side}Thumb${j}`));
      return names;
    };
    const fingers = new Map<string, THREE.Object3D>();
    for (const name of chain('right')) {
      const bone = new THREE.Object3D();
      bone.position.set(-0.03, 0, 0);
      rig.hands.right.add(bone);
      fingers.set(name, bone);
    }
    const base = rig.humanoid;
    rig.humanoid = {
      getNormalizedBoneNode: (name) => fingers.get(name) ?? base.getNormalizedBoneNode(name),
    };
    env.attach('mug', 'right');
    for (let i = 0; i < 20; i += 1) env.step(0.05);
    const curled = fingers.get('rightIndexProximal')!.quaternion.angleTo(new THREE.Quaternion());
    expect(curled).toBeGreaterThan(0.5);
    env.releaseHeld();
    for (let i = 0; i < 20; i += 1) env.step(0.05);
    expect(fingers.get('rightIndexProximal')!.quaternion.angleTo(new THREE.Quaternion())).toBe(0);
  });

  describe('seat fit', () => {
    function seatRig(hipsY: number) {
      const hips = new THREE.Object3D();
      hips.position.set(0, hipsY, 0);
      rig.scene.add(hips);
      const bones = new Map<string, THREE.Object3D>([
        ['hips', hips],
        ['leftHand', rig.hands.left],
        ['rightHand', rig.hands.right],
      ]);
      rig.humanoid.getNormalizedBoneNode = (name) => bones.get(name) ?? null;
      return hips;
    }

    function cushionedSofa() {
      const node = stage.objectNode('sofa')!;
      node.clear();
      const cushion = new THREE.Mesh(
        new THREE.BoxGeometry(2, 0.4, 2),
        new THREE.MeshBasicMaterial(),
      );
      cushion.position.y = 0.2;
      node.add(cushion);
      node.updateMatrixWorld(true);
      return stage.worldTag('sofa', 'sit')!;
    }

    it('lowers a floating pelvis and lifts a sunken one onto the surface, then eases back when cleared', () => {
      const tag = cushionedSofa();
      const surface = stage.room.objects.find((o) => o.id === 'sofa')!.position[1] + 0.4;
      // The tag is a guess; the cushion is the truth.
      expect(tag.position[1]).toBeGreaterThan(surface - 0.25);
      rig.scene.scale.setScalar(1);
      rig.scene.rotation.y = 0;
      rig.scene.position.set(tag.position[0], 0, tag.position[2]);
      const hips = seatRig(surface - 0.05); // contact is 0.14 m below the surface
      rig.scene.updateWorldMatrix(true, true);
      env.setSeat('sofa');
      for (let i = 0; i < 120; i += 1) env.step(1 / 60);
      const contact = hips.getWorldPosition(new THREE.Vector3()).y - 0.09 * (0.9 / 0.95);
      expect(contact).toBeCloseTo(surface, 3);
      const fitted = rig.scene.position.y;
      expect(fitted).toBeGreaterThan(0.1);
      // Steady: more frames do not drift or accumulate.
      for (let i = 0; i < 60; i += 1) env.step(1 / 60);
      expect(rig.scene.position.y).toBeCloseTo(fitted, 6);
      env.clearSeat();
      for (let i = 0; i < 120; i += 1) env.step(1 / 60);
      expect(rig.scene.position.y).toBeCloseTo(0, 6);
    });

    it('while sitting down only holds the pelvis up on the surface, at once, and never lowers it', () => {
      const tag = cushionedSofa();
      const surface = stage.room.objects.find((o) => o.id === 'sofa')!.position[1] + 0.4;
      rig.scene.scale.setScalar(1);
      rig.scene.rotation.y = 0;
      rig.scene.position.set(tag.position[0], 0, tag.position[2]);
      const hips = seatRig(surface + 0.2); // still standing over the seat
      rig.scene.updateWorldMatrix(true, true);
      env.approachSeat('sofa');
      for (let i = 0; i < 60; i += 1) env.step(1 / 60);
      expect(rig.scene.position.y).toBe(0);
      // The clip carries the hips 5 cm into the cushion: one frame later the contact is on the surface.
      hips.position.y = surface - 0.05;
      rig.scene.updateWorldMatrix(true, true);
      env.step(1 / 60);
      const contact = () => hips.getWorldPosition(new THREE.Vector3()).y - 0.09 * (0.9 / 0.95);
      expect(contact()).toBeCloseTo(surface, 3);
      // Held: the full fit takes over and keeps it there.
      env.setSeat('sofa');
      for (let i = 0; i < 60; i += 1) env.step(1 / 60);
      expect(contact()).toBeCloseTo(surface, 3);
    });

    it('never moves the root further than the clamp', () => {
      const tag = cushionedSofa();
      rig.scene.scale.setScalar(1);
      rig.scene.rotation.y = 0;
      rig.scene.position.set(tag.position[0], 0, tag.position[2]);
      seatRig(0.1);
      env.setSeat('sofa');
      for (let i = 0; i < 300; i += 1) env.step(1 / 60);
      expect(rig.scene.position.y).toBeLessThanOrEqual(0.3 + 1e-9);
    });

    it('exposes the measured surface to planning', () => {
      const tag = cushionedSofa();
      const y = env.planWorld()!.seatSurfaceY!('sofa', tag.position[0], tag.position[2]);
      expect(y).toBeCloseTo(stage.room.objects.find((o) => o.id === 'sofa')!.position[1] + 0.4, 6);
    });
  });

  describe('seat pose', () => {
    /** A full stub avatar standing at the origin; the animation rewrites `animated` onto its bones each frame. */
    function seatedAvatar(hipsY: number) {
      const { rig: poseRig, humanoid } = buildStubAvatar();
      const body: AvatarRig = {
        scene: poseRig.scene,
        baseRotationY: 0,
        humanoid,
        restHipsHeight: 0.95,
        vrm0: false,
      };
      const standing = poseRig.readPose();
      const animated = seatedPose(poseRig, hipsY);
      const play = (pose = animated) => {
        poseRig.writePose(pose);
        env.step(1 / 60);
        env.solveContact(1 / 60);
      };
      return { body, poseRig, animated, standing, play };
    }

    it('lands a sit on the solved pose: the root moves with the solve, not the seat fit, and stand-up gives it all back', () => {
      const { body, poseRig, animated, standing, play } = seatedAvatar(0.3);
      env = new RoomSceneEnv({ stage: () => stage, rig: () => body });
      env.approachSeat('sofa');
      env.setStreamPlaying(true);
      play();
      env.setSeatEndPose('sofa', animated);
      for (let i = 0; i < 120; i += 1) play();
      env.setSeat('sofa');
      env.setStreamPlaying(false);
      for (let i = 0; i < 60; i += 1) play();
      // The sunk pelvis was raised by the solve (the seat fit alone is clamped to 0.3 m; the solve needs 0.25 or so).
      const lifted = body.scene.position.y;
      expect(lifted).toBeGreaterThan(0.15);
      expect(poseRig.readPose().bones.leftUpperLeg).not.toEqual(animated.bones.leftUpperLeg);
      // Steady: nothing drifts or piles up while seated.
      for (let i = 0; i < 120; i += 1) play();
      expect(body.scene.position.y).toBeCloseTo(lifted, 6);
      env.clearSeat();
      for (let i = 0; i < 180; i += 1) play(standing);
      expect(body.scene.position.y).toBeCloseTo(0, 3);
      expect(poseRig.readPose().bones.leftUpperLeg).toEqual(standing.bones.leftUpperLeg);
    });

    it('puts the solve in the motion trace snapshot and refuses an end pose it cannot solve', () => {
      const { body, animated } = seatedAvatar(0.3);
      env = new RoomSceneEnv({ stage: () => stage, rig: () => body });
      expect(() => env.setSeatEndPose('sofa', animated)).toThrow(/not ready/);
      env.approachSeat('sofa');
      env.setSeatEndPose('sofa', animated);
      const snapshot = (
        env as unknown as {
          contactSnapshot(rig: AvatarRig, contact: object, reason: string): unknown;
        }
      ).contactSnapshot(body, { traceSnapshot: () => ({}) }, 'sample');
      expect(snapshot).toMatchObject({
        seatPose: { bodyMoveM: expect.any(Number), residual: { furniturePen: expect.any(Number) } },
      });
    });
  });

  describe('grip snap', () => {
    it('eases the grab point into the palm and still puts the object down', () => {
      const mug = stage.objectNode('mug')!;
      rig.scene.scale.setScalar(1);
      rig.scene.rotation.y = 0;
      rig.scene.position.set(0, 0, 0);
      rig.hands.right.position.set(0.7, 1.3, 0.5); // well away from the mug
      rig.scene.updateWorldMatrix(true, true);
      expect(env.attach('mug', 'right')).toBe(true);
      for (let i = 0; i < 60; i += 1) env.step(1 / 60);
      const centre = new THREE.Box3().setFromObject(mug).getCenter(new THREE.Vector3());
      const tag = room.objects.find((o) => o.id === 'mug')!.tags?.grab;
      const grab = tag
        ? mug.localToWorld(new THREE.Vector3(tag.position[0], tag.position[1], tag.position[2]))
        : centre;
      const palm = rig.hands.right.getWorldPosition(new THREE.Vector3());
      expect(grab.distanceTo(palm)).toBeLessThan(1e-3);
      env.detach({ t: 1, kind: 'detach', objectId: 'mug', hand: 'right' });
      expect(mug.parent).toBe(stage.propParent);
      expect(env.carriedIds).toEqual([]);
    });

    it('aims at the middle of the palm when the hand has a middle finger', () => {
      const knuckle = new THREE.Object3D();
      knuckle.position.set(0, 0, 0.1);
      rig.hands.right.add(knuckle);
      const bones = new Map<string, THREE.Object3D>([
        ['rightHand', rig.hands.right],
        ['rightMiddleProximal', knuckle],
      ]);
      rig.humanoid.getNormalizedBoneNode = (name) => bones.get(name) ?? null;
      rig.scene.scale.setScalar(1);
      rig.scene.rotation.y = 0;
      rig.scene.position.set(0, 0, 0);
      rig.hands.right.position.set(0.7, 1.3, 0.5);
      rig.scene.updateWorldMatrix(true, true);
      env.attach('mug', 'right');
      for (let i = 0; i < 60; i += 1) env.step(1 / 60);
      const mug = stage.objectNode('mug')!;
      const tag = room.objects.find((o) => o.id === 'mug')!.tags?.grab;
      const grab = tag
        ? mug.localToWorld(new THREE.Vector3(tag.position[0], tag.position[1], tag.position[2]))
        : new THREE.Box3().setFromObject(mug).getCenter(new THREE.Vector3());
      const palm = rig.hands.right.localToWorld(new THREE.Vector3(0, 0, 0.05));
      expect(grab.distanceTo(palm)).toBeLessThan(1e-3);
    });
  });
});
