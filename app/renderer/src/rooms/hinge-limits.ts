/**
 * The tight limits a seated pose keeps on its hinge joints: an elbow or knee is a hinge, so its swing sideways from
 * the bending plane stays within 15 degrees and its twist within 30. These are stricter than the app's anatomical
 * `JointLimits`, which only keep a pose humanly possible.
 */
import { swingTwist, type Pose, type Quat } from './pose-math.js';

const HINGE_SIDEWAYS_LIMIT_DEG = 15;
const HINGE_TWIST_LIMIT_DEG = 30;
export const HINGES: ReadonlyArray<readonly [string, 0 | 1]> = [
  ['leftLowerLeg', 1],
  ['rightLowerLeg', 1],
  ['leftLowerArm', 0],
  ['rightLowerArm', 0],
];

export type HingeComponent = 'twist' | 'sideways';

/** How far past the tight limits a hinge joint's rotation is, in degrees (negative inside them), and which part is worse. */
export function hingeExcess(
  q: Quat,
  twistAxis: 0 | 1,
): { excess: number; component: HingeComponent } {
  const { twistDeg, swing } = swingTwist(q, twistAxis);
  const sideways = (Math.abs(swing[2]) * 180) / Math.PI - HINGE_SIDEWAYS_LIMIT_DEG;
  const twist = Math.abs(twistDeg) - HINGE_TWIST_LIMIT_DEG;
  return sideways > twist
    ? { excess: sideways, component: 'sideways' }
    : { excess: twist, component: 'twist' };
}

/** The worst excess over the tight limits among the elbows and knees of one pose (0 when all are inside). */
export function hingeExcessDeg(pose: Pose): number {
  let worst = 0;
  for (const [name, twistAxis] of HINGES) {
    const q = pose.bones[name];
    if (q) worst = Math.max(worst, hingeExcess(q, twistAxis).excess);
  }
  return worst;
}
