import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import type { Pose } from '../rooms/pose-math.js';

export type AvatarAnimationIntent = 'play' | 'pose';

export interface AvatarAnimationTiming {
  startAt?: number;
  onStart?: (startAt: number) => void;
}

export interface VRMPoseExpressions {
  presets?: Partial<
    Record<
      | 'happy'
      | 'angry'
      | 'sad'
      | 'relaxed'
      | 'surprised'
      | 'neutral'
      | 'blink'
      | 'blinkLeft'
      | 'blinkRight'
      | 'lookUp'
      | 'lookDown'
      | 'lookLeft'
      | 'lookRight'
      | 'aa'
      | 'ih'
      | 'ou'
      | 'ee'
      | 'oh',
      number
    >
  >;
  custom?: Record<string, number>;
}

export interface VRMPoseData {
  // Can be either flat bone format (legacy) or nested with expressions
  [boneName: string]:
    | { rotation: number[]; position?: number[] | null }
    | Record<string, { rotation: number[]; position?: number[] | null }>
    | VRMPoseExpressions
    | string
    | undefined;
  sourceVrmVersion?: '0' | '1';
  bones?: Record<string, { rotation: number[]; position?: number[] | null }>;
  expressions?: VRMPoseExpressions;
}

/**
 * Configuration for pose transition animations.
 * Allows customizing easing and staggering behavior.
 */
export interface PoseTransitionConfig {
  /**
   * Factor controlling how much bones are staggered based on chain depth.
   * 0 = no staggering (all bones move simultaneously)
   * 0.15 = moderate staggering (default, natural wave effect)
   * 0.3 = heavy staggering (very pronounced cascade)
   */
  staggerFactor?: number;
  /**
   * Easing function for the transition.
   * 'linear' = constant speed (current behavior)
   * 'easeOut' = starts fast, slows at end (default, natural deceleration)
   * 'easeInOut' = slow start and end (smooth both ways)
   */
  easing?: 'linear' | 'easeOut' | 'easeInOut';
}

/** What the avatar does after a clip's last frame: keep it ('hold'), or drop it at once ('release'). */
export type ClipEndAction = 'hold' | 'release' | undefined;

export interface AvatarAnimationRequest {
  slug: string;
  intent: AvatarAnimationIntent;
  source?: string;
  timing?: AvatarAnimationTiming;
  /**
   * A .vrma binary to play once instead of a library clip (e.g. a chunk streamed from the local
   * motion service). It is registered under `slug` for this playback only.
   */
  vrmaBinary?: ArrayBuffer;
  /**
   * Called when the clip has played to its end (not when it is cancelled). Returning 'hold' keeps the
   * last frame until another clip is requested (idle motion stays suspended); 'release' stops the clip
   * at once instead of fading it out, for a handover to the idle pose.
   */
  onEnd?: () => ClipEndAction;
  /**
   * Called once a streamed clip has been parsed, with the pose its last frame puts the body in. Not called for a
   * clip that does not key the hips.
   */
  onEndPose?: (pose: Pose) => void;
  /** The clip starts where the previous one ended, so it is not blended in from the idle pose. */
  continuation?: boolean;
  /** Which avatar the request is for. Absent means 'echo'; an actor only consumes its own. */
  avatarId?: string;
}

export type AvatarAnimationEvent =
  | { type: 'enqueue'; request: AvatarAnimationRequest }
  | {
      type: 'applyPose';
      pose: VRMPoseData;
      source?: string;
      transitionDuration?: number;
      transitionConfig?: PoseTransitionConfig;
      avatarId?: string;
    }
  | { type: 'response'; avatarId?: string };

type AnimationListener = (event: AvatarAnimationEvent) => void;

type Unsubscribe = () => void;

export interface AvatarAnimationBus {
  enqueue(request: AvatarAnimationRequest): void;
  applyPose(
    pose: VRMPoseData,
    source?: string,
    transitionDuration?: number,
    transitionConfig?: PoseTransitionConfig,
    avatarId?: string,
  ): void;
  signalResponse(avatarId?: string): void;
  subscribe(listener: AnimationListener): Unsubscribe;
}

class AnimationBus implements AvatarAnimationBus {
  private readonly listeners = new Set<AnimationListener>();

  enqueue(request: AvatarAnimationRequest) {
    this.emit({ type: 'enqueue', request });
  }

  applyPose(
    pose: VRMPoseData,
    source?: string,
    transitionDuration?: number,
    transitionConfig?: PoseTransitionConfig,
    avatarId?: string,
  ) {
    this.emit({
      type: 'applyPose',
      pose,
      source,
      transitionDuration,
      transitionConfig,
      ...(avatarId !== undefined ? { avatarId } : {}),
    });
  }

  signalResponse(avatarId?: string) {
    this.emit({ type: 'response', ...(avatarId !== undefined ? { avatarId } : {}) });
  }

  subscribe(listener: AnimationListener): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: AvatarAnimationEvent) {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.error('[avatar-animation-bus] listener threw an error', error);
      }
    }
  }
}

const AnimationBusContext = createContext<AvatarAnimationBus | null>(null);

export interface AnimationBusProviderProps {
  children: ReactNode;
  bus?: AvatarAnimationBus;
}

export function createAvatarAnimationBus(): AvatarAnimationBus {
  return new AnimationBus();
}

export function AnimationBusProvider({ children, bus }: AnimationBusProviderProps) {
  const resolvedBus = useMemo(() => bus ?? new AnimationBus(), [bus]);
  return (
    <AnimationBusContext.Provider value={resolvedBus}>{children}</AnimationBusContext.Provider>
  );
}

export function useAvatarAnimationBus(): AvatarAnimationBus | null {
  return useContext(AnimationBusContext);
}

export function useAvatarAnimationQueue(listener: AnimationListener | null | undefined) {
  const bus = useContext(AnimationBusContext);

  useEffect(() => {
    if (!bus || !listener) {
      return;
    }

    return bus.subscribe(listener);
  }, [bus, listener]);
}
