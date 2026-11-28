import type * as THREE from 'three';
import { TRACKED_BONES } from './pose-rig.js';
import type { Pose, Quat, Vec3 } from './pose-math.js';

/**
 * The pose a clip's last frame puts the avatar's bones in, read from its tracks (the bones are named by their
 * nodes, as the app's clip builder names them). Null when the clip does not key the hips' position. Bones the clip
 * does not key are not in the result.
 */
export function clipEndPose(
  clip: THREE.AnimationClip,
  humanoid: { getNormalizedBoneNode(name: string): THREE.Object3D | null | undefined },
): Pose | null {
  const bones: Record<string, Quat> = {};
  let hips: Vec3 | null = null;
  for (const name of TRACKED_BONES) {
    const node = humanoid.getNormalizedBoneNode(name);
    if (!node) continue;
    const rotation = clip.tracks.find((track) => track.name === `${node.name}.quaternion`);
    if (rotation && rotation.values.length >= 4) {
      const v = rotation.values;
      const at = v.length - 4;
      bones[name] = [v[at] ?? 0, v[at + 1] ?? 0, v[at + 2] ?? 0, v[at + 3] ?? 1];
    }
    if (name === 'hips') {
      const position = clip.tracks.find((track) => track.name === `${node.name}.position`);
      if (position && position.values.length >= 3) {
        const v = position.values;
        const at = v.length - 3;
        hips = [v[at] ?? 0, v[at + 1] ?? 0, v[at + 2] ?? 0];
      }
    }
  }
  return hips ? { bones, hips } : null;
}
