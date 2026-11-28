import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { clipEndPose } from '../../src/rooms/clip-end-pose.js';

function humanoid(names: Record<string, string>) {
  const nodes = new Map(
    Object.entries(names).map(([bone, nodeName]) => {
      const node = new THREE.Object3D();
      node.name = nodeName;
      return [bone, node] as const;
    }),
  );
  return { getNormalizedBoneNode: (bone: string) => nodes.get(bone) ?? null };
}

describe('clip end pose', () => {
  it('reads the last keyframe of every keyed bone and of the hips position', () => {
    const clip = new THREE.AnimationClip('sit', 1, [
      new THREE.QuaternionKeyframeTrack('N_Hips.quaternion', [0, 1], [0, 0, 0, 1, 0, 0.25, 0, 0.5]),
      new THREE.VectorKeyframeTrack('N_Hips.position', [0, 1], [0, 0.5, 0, 0.25, 0.5, 0.125]),
      new THREE.QuaternionKeyframeTrack(
        'N_Spine.quaternion',
        [0, 1],
        [0, 0, 0, 1, 0.25, 0, 0, 0.5],
      ),
    ]);
    const pose = clipEndPose(
      clip,
      humanoid({ hips: 'N_Hips', spine: 'N_Spine', chest: 'N_Chest' }),
    );
    expect(pose).toEqual({
      bones: { hips: [0, 0.25, 0, 0.5], spine: [0.25, 0, 0, 0.5] },
      hips: [0.25, 0.5, 0.125],
    });
  });

  it('is null for a clip that does not key the hips position', () => {
    const clip = new THREE.AnimationClip('wave', 1, [
      new THREE.QuaternionKeyframeTrack('N_Hips.quaternion', [0, 1], [0, 0, 0, 1, 0, 0, 0, 1]),
    ]);
    expect(clipEndPose(clip, humanoid({ hips: 'N_Hips' }))).toBeNull();
  });
});
