/**
 * Runs scene actions one at a time. Each action is planned (scene-actions.ts) into one motion
 * stream, whose chunks are played as they arrive; when the last chunk has played, the avatar's root
 * is moved to where the motion ended (the "bake") and the next action starts from there. The
 * executor knows nothing about WebGL: the world comes in through `SceneEnv` and the motion service
 * and animation playback through `SceneBridge`, so it runs in tests with fakes.
 */
import type { ClipEndAction } from '../avatar/animation-bus.js';
import type {
  AvatarMotionChunkEvent,
  AvatarMotionEndPose,
  AvatarMotionJoint,
  AvatarMotionObserved,
  AvatarMotionTarget,
  AvatarMotionStreamRequest,
  AvatarMotionStreamResult,
  AvatarRestSkeleton,
} from '../avatar/types.js';
import {
  INITIAL_STATE,
  planAction,
  type ActionPlan,
  type AvatarState,
  type Hand,
  type PlanWorld,
  type PlannedStream,
  type SceneAction,
  type StreamEvent,
} from './scene-actions.js';
import type { LimbEnd } from './contact-body.js';
import type { Pose } from './pose-math.js';
import type { AvatarOccupancy } from './room-occupancy.js';
import { bakedRootPose, worldToMotion, type RootPose } from './scene-frames.js';
import type { Vec3 } from '../../../main/src/shared/rooms/types.js';
import {
  isMotionTraceEnabled,
  isSettleRetryEnabled,
  round,
  trace as defaultTrace,
  type TraceFn,
} from './motion-trace.js';

export type { ClipEndAction };

export interface ChunkHooks {
  /** Start where the previous clip ended, with no blend-in. */
  continuation: boolean;
  onStart(): void;
  onEnd(): ClipEndAction;
  /** Present on the last chunk of a sit: called with the pose the clip ends in, once it is parsed. */
  onEndPose?(pose: Pose): void;
}

/** The motion service and animation playback, as the executor needs them. */
export interface SceneBridge {
  streamMotion(request: AvatarMotionStreamRequest): Promise<AvatarMotionStreamResult>;
  /** Stops generating; the stream's promise then rejects. */
  cancelMotion?(streamId: string): void;
  playChunk(chunk: AvatarMotionChunkEvent, hooks: ChunkHooks): void;
  avatarRest?(): AvatarRestSkeleton | undefined;
}

/** A limb end that is not where the animation put it (see ContactBody), with where it is, in the world. */
export interface ContactReport {
  end: LimbEnd;
  /** The object in the way, when known. */
  objectId: string | null;
  distance: number;
  seconds: number;
  /** Where the limb end is (metres, world). */
  actual: Vec3;
  /** Where the animation put it. */
  animated: Vec3;
}

/** The room and the avatar in it. */
export interface SceneEnv {
  /** A snapshot for planning, or null while there is no room or avatar. */
  planWorld(): PlanWorld | null;
  setRootPose(pose: RootPose): void;
  attach(objectId: string, hand: Hand): boolean;
  detach(event: StreamEvent): void;
  /** Puts every carried object back where it came from (the room is going away). */
  releaseHeld(): void;
  /** The avatar is sitting down on this object: keep the pelvis from sinking below its surface while the clip lowers it. */
  approachSeat?(objectId: string): void;
  /** The avatar sat down on this object and its sit clip is held: fit the pelvis onto the seat surface. */
  setSeat?(objectId: string): void;
  /** The avatar is standing (or getting up): let the seat fit ease away. */
  clearSeat?(): void;
  /** The pose the sit on this object ends in is known: solve how the body lands on the seat and blend that in. */
  setSeatEndPose?(objectId: string, pose: Pose): void;
  /** Whether a motion stream is playing for this avatar now (the seated head settle only runs while none is). */
  setStreamPlaying?(playing: boolean): void;
  /** Limb ends that are missing their animated place right now. Absent without a contact solver. */
  contactMisses?(): ContactReport[];
  /** Calls `listener` when a limb end starts to miss; returns the unsubscribe function. */
  onContactMiss?(listener: (report: ContactReport) => void): () => void;
  /** The pelvis in the world now. */
  hipsPosition?(): Vec3 | null;
}

export type SceneActivity =
  | { type: 'start'; id: string; label: string }
  | { type: 'done'; id: string; detail?: string }
  | { type: 'failed'; id: string; message: string }
  | { type: 'skipped'; label: string; reason: string };

export interface SceneExecutorOptions {
  newId?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Milliseconds, for how long ago a failure was (default Date.now). */
  now?: () => number;
  /** This avatar's id in the motion trace (default 'echo'). */
  avatarId?: string;
  /** Where trace lines go (default the motion trace in motion-trace.ts). */
  trace?: TraceFn;
  /** Whether tracing is on; the trace builders do not run while it is not (default: the motion trace switch). */
  tracing?: () => boolean;
  /** Whether a sit that ends with legs in furniture is re-tried with settle streams (default: the debug switch, off). */
  settleRetries?: () => boolean;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface ScheduledEvent {
  handle: unknown;
  event: StreamEvent;
  fired: boolean;
}

interface RunningStream {
  id: string;
  planned: PlannedStream;
  interruptible: boolean;
  enqueued: number;
  finished: number;
  lastEndPose?: AvatarMotionEndPose;
  generationEnded: boolean;
  failed: boolean;
  cancelled: boolean;
  session?: string;
  pending: StreamEvent[];
  timers: ScheduledEvent[];
  settled: boolean;
  done: Deferred;
}

/** Decides at its turn, from where the avatar is by then, which actions to run (none: nothing happens). */
export type PlanBuilder = (world: PlanWorld, state: AvatarState) => SceneAction[];

type QueueItem =
  | { type: 'action'; action: SceneAction }
  | { type: 'task'; label: string; run: () => Promise<unknown>; always?: boolean }
  | { type: 'plan'; label: string; build: PlanBuilder };

const MAX_INSERT_DEPTH = 4;
/** A failed reach is told to the LLM for this long. */
export const FAILURE_MEMORY_MS = 60_000;
/** After a sit has played, how long to let the limbs settle before judging whether they followed (ms). */
const CONTACT_SETTLE_MS = 600;
/** Settle streams per action. */
export const MAX_REPLANS = 2;
/** A miss on a limb the action did not aim at only matters once it has lasted this long (seconds). */
const UNTARGETED_MISS_SECONDS = 1;
/** A leg end must be further than this from its animated place (metres) before a repair stream is worth playing. */
export const REPAIR_MISS_DISTANCE = 0.1;

const LEG_JOINT: Partial<Record<LimbEnd, AvatarMotionJoint>> = {
  leftKnee: 'left_knee',
  rightKnee: 'right_knee',
  leftFoot: 'left_ankle',
  rightFoot: 'right_ankle',
};

const LIMB_NAME: Record<LimbEnd, string> = {
  leftKnee: 'left knee',
  rightKnee: 'right knee',
  leftFoot: 'left foot',
  rightFoot: 'right foot',
  leftHand: 'left hand',
  rightHand: 'right hand',
};
const DEFAULT_CHUNK_SECONDS = 2;
/** A chunk that ends within this of the stream's duration is its last (seconds). */
const LAST_CHUNK_SLACK_S = 0.25;

export class SceneActionExecutor {
  private env: SceneEnv | null = null;
  private bridge: SceneBridge | null = null;
  private state: AvatarState = { ...INITIAL_STATE };
  private queue: QueueItem[] = [];
  private streams = new Map<string, RunningStream>();
  private running = false;
  /** This avatar's claims in the room, from the last plan's world; null with a single avatar. */
  private occupancy: AvatarOccupancy | null = null;
  /** Bumped by `reset`; work that started under an older generation stops touching state. */
  private generation = 0;
  /** Bumped by `interrupt`; the rest of an interrupted action chain is dropped. */
  private epoch = 0;
  private listeners = new Set<(activity: SceneActivity) => void>();
  private interruptListeners = new Set<() => void>();
  private readonly newId: () => string;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly now: () => number;
  private failures: Array<{ text: string; at: number }> = [];
  private readonly avatarId: string;
  private readonly traceFn: TraceFn;
  private readonly isTracing: () => boolean;
  private readonly settleRetries: () => boolean;

  constructor(options: SceneExecutorOptions = {}) {
    this.avatarId = options.avatarId ?? 'echo';
    this.traceFn = options.trace ?? defaultTrace;
    this.isTracing = options.tracing ?? isMotionTraceEnabled;
    this.settleRetries = options.settleRetries ?? isSettleRetryEnabled;
    this.now = options.now ?? (() => Date.now());
    this.newId = options.newId ?? (() => Math.random().toString(36).slice(2, 10));
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Writes a motion trace line; `build` runs only while tracing is on. */
  private tr(kind: string, build: () => Record<string, unknown>): void {
    if (this.isTracing()) this.traceFn(this.avatarId, kind, build);
  }

  setBridge(bridge: SceneBridge | null): void {
    this.bridge = bridge;
  }

  /** Binds the room the avatar is in. A different (or no) room resets everything first. */
  setEnv(env: SceneEnv | null): void {
    if (env === this.env) return;
    this.reset();
    this.env = env;
  }

  onActivity(listener: (activity: SceneActivity) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): AvatarState {
    return this.state;
  }

  /** A snapshot of the room and the avatar in it for planning, or null while there is no room or avatar. */
  world(): PlanWorld | null {
    return this.env?.planWorld() ?? null;
  }

  /** What the body could not do lately ("couldn't reach ... (blocked by ...)"), newest last, for the LLM. */
  recentFailures(): string[] {
    const cutoff = this.now() - FAILURE_MEMORY_MS;
    this.failures = this.failures.filter((failure) => failure.at >= cutoff);
    return this.failures.map((failure) => failure.text);
  }

  /** Milliseconds until the oldest remembered failure is forgotten; null when there is none. */
  nextFailureExpiryMs(): number | null {
    if (this.recentFailures().length === 0) return null;
    const oldest = Math.min(...this.failures.map((failure) => failure.at));
    return Math.max(0, oldest + FAILURE_MEMORY_MS - this.now());
  }

  /** Called after each `interrupt` (the user spoke, woke the avatar or tapped). */
  onInterrupt(listener: () => void): () => void {
    this.interruptListeners.add(listener);
    return () => {
      this.interruptListeners.delete(listener);
    };
  }

  /** True while an action is queued or running. */
  get busy(): boolean {
    return this.running || this.queue.length > 0;
  }

  /** Queues actions after whatever is already waiting. */
  submit(actions: SceneAction[]): void {
    if (!this.env || !this.bridge) {
      console.warn('[scene-actions] ignoring scene actions: no room is active');
      return;
    }
    for (const action of actions) this.queue.push({ type: 'action', action });
    void this.pump();
  }

  /**
   * Queues a decision: when its turn comes, `build` looks at the room and the avatar as they are by
   * then and returns the actions to run (for example, walk home only if it wandered off).
   */
  submitPlan(label: string, build: PlanBuilder): void {
    if (!this.env || !this.bridge) return;
    this.queue.push({ type: 'plan', label, build });
    void this.pump();
  }

  /**
   * Queues a body gesture ({move:...}) behind the scene actions. It is skipped, with a warning,
   * while seated: a gesture generated from a standing start would not fit the seated pose.
   */
  submitGesture(label: string, run: () => Promise<unknown>): void {
    this.queue.push({ type: 'task', label, run });
    void this.pump();
  }

  /**
   * Queues a callback behind everything queued so far; it runs whatever the avatar is doing (also when the
   * action before it was skipped or failed). Like anything queued, it is dropped when the user interrupts.
   * Used to leave for another place once the walk to the door is over.
   */
  submitAfter(label: string, run: () => unknown): void {
    this.queue.push({ type: 'task', label, run: async () => run(), always: true });
    void this.pump();
  }

  /**
   * The user spoke, woke the avatar or tapped: forget what was queued and stop a walk or turn in
   * progress where the avatar is. Sitting, standing up, picking up and putting down finish, and a
   * seated avatar stays seated.
   */
  interrupt(): void {
    this.epoch += 1;
    this.queue.length = 0;
    this.occupancy?.cancelWalk();
    for (const stream of this.streams.values()) {
      if (stream.interruptible && !stream.cancelled) this.cancelStream(stream);
    }
    for (const listener of [...this.interruptListeners]) {
      try {
        listener();
      } catch (error) {
        console.error('[scene-actions] interrupt listener threw', error);
      }
    }
  }

  /** The room changed or went away: cancel everything, put carried things back and forget the state. */
  reset(): void {
    this.generation += 1;
    this.epoch += 1;
    this.queue.length = 0;
    this.running = false;
    for (const stream of this.streams.values()) {
      this.cancelStream(stream);
      this.clearTimers(stream);
      if (!stream.settled) this.emit({ type: 'done', id: stream.id, detail: 'cancelled' });
      stream.settled = true;
      stream.done.resolve();
    }
    this.streams.clear();
    this.env?.setStreamPlaying?.(false);
    try {
      this.env?.releaseHeld();
    } catch (error) {
      console.warn('[scene-actions] could not put the held object down', error);
    }
    this.env?.clearSeat?.();
    this.state = { ...INITIAL_STATE };
    try {
      this.occupancy?.releaseAll();
    } catch (error) {
      console.warn('[scene-actions] could not release the room claims', error);
    }
    this.occupancy = null;
  }

  /** Takes a motion chunk if it belongs to a scene stream; returns false for any other stream. */
  handleChunk(chunk: AvatarMotionChunkEvent): boolean {
    const stream = this.streams.get(chunk.streamId);
    if (!stream) return false;
    if (stream.cancelled || !this.bridge) return true;
    stream.enqueued += 1;
    if (chunk.endPose) stream.lastEndPose = chunk.endPose;
    this.tr('stream.chunk', () => ({
      streamId: chunk.streamId,
      label: stream.planned.label,
      index: chunk.index,
      start: chunk.start,
      duration: chunk.duration ?? null,
      endPose: chunk.endPose ?? null,
    }));
    const length = chunk.duration ?? DEFAULT_CHUNK_SECONDS;
    const { outcome, repair, request } = stream.planned;
    const landsOn =
      outcome.posture === 'seated' &&
      !repair &&
      chunk.start + length >= request.duration - LAST_CHUNK_SLACK_S
        ? outcome.seat.objectId
        : null;
    this.bridge.playChunk(chunk, {
      ...(landsOn ? { onEndPose: (pose: Pose) => this.landSeat(landsOn, pose) } : {}),
      continuation: chunk.index > 0 || stream.planned.request.continueFrom !== undefined,
      onStart: () => this.chunkStarted(stream, chunk.start, length),
      onEnd: () => this.chunkEnded(stream),
    });
    return true;
  }

  private landSeat(objectId: string, pose: Pose): void {
    try {
      this.env?.setSeatEndPose?.(objectId, pose);
    } catch (error) {
      console.warn(
        '[scene-actions] could not solve the seated pose; the seat fit lands the sit',
        error,
      );
    }
  }

  // -- Queue ----------------------------------------------------------------------------------

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const generation = this.generation;
    try {
      while (generation === this.generation) {
        const item = this.queue.shift();
        if (!item) break;
        const epoch = this.epoch;
        try {
          if (item.type === 'task') {
            if (this.state.posture === 'seated' && !item.always) {
              console.warn(`[scene-actions] skipping "${item.label}" while seated`);
              this.emit({ type: 'skipped', label: item.label, reason: 'the avatar is seated' });
            } else {
              await item.run();
            }
          } else if (item.type === 'plan') {
            await this.runPlan(item, generation, epoch);
          } else {
            await this.runAction(item.action, generation, epoch, 0);
          }
        } catch (error) {
          console.warn('[scene-actions] an action failed', error);
        }
      }
    } finally {
      if (generation === this.generation) this.running = false;
    }
  }

  private async runPlan(
    item: Extract<QueueItem, { type: 'plan' }>,
    generation: number,
    epoch: number,
  ): Promise<void> {
    const world = this.env?.planWorld();
    if (!world) return;
    let actions: SceneAction[];
    try {
      actions = item.build(world, this.state);
    } catch (error) {
      console.warn(`[scene-actions] could not decide "${item.label}"`, error);
      return;
    }
    for (const action of actions) await this.runAction(action, generation, epoch, 0);
  }

  private stale(generation: number, epoch: number): boolean {
    return generation !== this.generation || epoch !== this.epoch;
  }

  private async runAction(
    action: SceneAction,
    generation: number,
    epoch: number,
    depth: number,
  ): Promise<void> {
    if (this.stale(generation, epoch)) return;
    const env = this.env;
    if (!env) return;
    const world = env.planWorld();
    if (!world) {
      console.warn('[scene-actions] the avatar is not ready for', action.kind);
      return;
    }
    this.occupancy = world.occupancy ?? null;
    let plan: ActionPlan;
    try {
      plan = planAction(world, this.state, action);
    } catch (error) {
      console.warn('[scene-actions] could not plan', action.kind, error);
      return;
    }
    this.tr('plan', () => this.describePlan(action, plan, world, depth));
    if (plan.type === 'skip') {
      console.warn(`[scene-actions] skipping ${action.kind}: ${plan.reason}`);
      this.emit({ type: 'skipped', label: describeAction(action), reason: plan.reason });
      return;
    }
    if (plan.type === 'insert') {
      if (depth >= MAX_INSERT_DEPTH) {
        console.warn(`[scene-actions] giving up on ${action.kind}: too many steps to get ready`);
        return;
      }
      for (const inserted of plan.actions)
        await this.runAction(inserted, generation, epoch, depth + 1);
      await this.runAction(action, generation, epoch, depth + 1);
      return;
    }
    // Watch the limbs while the stream plays (and settles): a sit that leaves a leg in the sofa is corrected.
    // The misses seen name the blocker even after the solver has since lifted the limb clear.
    const blockers = new Map<LimbEnd, string>();
    const watching = plan.stream.settle
      ? env.onContactMiss?.((report) => {
          if (report.objectId) blockers.set(report.end, report.objectId);
        })
      : undefined;
    try {
      await this.runStream(plan.stream, generation, epoch);
      if (plan.stream.settle && env.contactMisses && !this.stale(generation, epoch)) {
        await this.settleContact(env, world, plan.stream, blockers, generation, epoch);
      }
    } finally {
      watching?.();
    }
  }

  // -- Contact feedback -----------------------------------------------------------------------

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.setTimer(resolve, ms);
    });
  }

  /**
   * After a sit has played: if a leg is stuck in furniture (the body could not follow the pose the model
   * planned), continue the stream for a moment with the real pose as `observed` and the stuck joint's target
   * moved to where the solver left it, so the model plans from where the body is. At most MAX_REPLANS times;
   * after that the failure is recorded and the avatar stays as it is. Never throws: a failed replan leaves
   * things as they were.
   */
  private async settleContact(
    env: SceneEnv,
    world: PlanWorld,
    original: PlannedStream,
    blockers: Map<LimbEnd, string>,
    generation: number,
    epoch: number,
  ): Promise<void> {
    if (original.outcome.posture !== 'seated') return;
    if (!this.settleRetries()) {
      this.tr('settle.disabled', () => ({ label: original.label }));
      return;
    }
    let current = original;
    try {
      for (let attempt = 0; ; attempt += 1) {
        await this.wait(CONTACT_SETTLE_MS);
        if (this.stale(generation, epoch) || this.state.posture !== 'seated' || !this.state.seat)
          return;
        const missing = this.legMisses(env, current);
        this.tr('settle.check', () => ({
          label: original.label,
          attempt,
          misses: missing.map((miss) => this.describeMiss(miss)),
          blockers: Object.fromEntries(blockers),
        }));
        if (missing.length === 0) return;
        for (const miss of missing) if (miss.objectId) blockers.set(miss.end, miss.objectId);
        if (attempt >= MAX_REPLANS) {
          this.tr('settle.giveup', () => ({
            label: original.label,
            attempts: attempt,
            misses: missing.map((miss) => this.describeMiss(miss)),
          }));
          this.recordFailure(world, original.label, missing, blockers);
          return;
        }
        const repair = this.buildRepair(env, original, current, missing, this.state.seat.session);
        if (!repair) {
          this.tr('settle.no-repair', () => ({ label: original.label, attempt }));
          return;
        }
        this.tr('settle.repair', () => ({
          label: repair.label,
          attempt,
          triggeredBy: missing.map((miss) => this.describeMiss(miss)),
          observed: repair.request.observed ?? null,
          request: repair.request,
        }));
        try {
          await this.runStream(repair, generation, epoch);
        } catch (error) {
          console.warn('[scene-actions] the settle stream failed', error);
          this.tr('settle.outcome', () => ({
            label: original.label,
            attempt,
            outcome: 'error',
            message: String(error),
          }));
          return;
        }
        this.tr('settle.outcome', () => ({ label: original.label, attempt, outcome: 'played' }));
        current = repair;
      }
    } catch (error) {
      console.warn('[scene-actions] could not settle the legs', error);
    }
  }

  /** Leg ends still missing that the action aimed at, or that have been missing for a while. */
  private legMisses(env: SceneEnv, planned: PlannedStream): ContactReport[] {
    const aimed = new Set(
      (planned.request.targets ?? []).flatMap((target) => (target.joint ? [target.joint] : [])),
    );
    return (env.contactMisses?.() ?? []).filter((miss) => {
      const joint = LEG_JOINT[miss.end];
      return (
        joint !== undefined &&
        miss.distance > REPAIR_MISS_DISTANCE &&
        (aimed.has(joint) || miss.seconds > UNTARGETED_MISS_SECONDS)
      );
    });
  }

  /** The stream that carries on from the sit with the real pose pinned at its start. Null when it cannot be built. */
  private buildRepair(
    env: SceneEnv,
    original: PlannedStream,
    current: PlannedStream,
    missing: ContactReport[],
    session: string,
  ): PlannedStream | null {
    const settle = original.settle;
    if (!settle || !session) return null;
    const { frame } = original;
    const toMotion = (p: Vec3): [number, number, number] => {
      const [x, z] = worldToMotion(frame, p[0], p[2]);
      return [roundMm(x), roundMm(p[1] / frame.scale), roundMm(z)];
    };
    // The joint targets so far (the last stream's), with the stuck ends moved to where the body really is.
    const positions = new Map<AvatarMotionJoint, [number, number, number]>();
    for (const target of current.request.targets ?? []) {
      if (target.joint && target.position) positions.set(target.joint, target.position);
    }
    const observed: AvatarMotionObserved = { joints: {} };
    for (const miss of missing) {
      const joint = LEG_JOINT[miss.end];
      if (!joint) continue;
      const here = toMotion(miss.actual);
      positions.set(joint, here);
      observed.joints = { ...observed.joints, [joint]: here };
    }
    const hips = env.hipsPosition?.() ?? null;
    if (hips) {
      const [x, y, z] = toMotion(hips);
      observed.root = [x, z];
      observed.height = y;
    }
    const holdFrom = settle.targets.reduce((least, target) => Math.min(least, target.t), Infinity);
    const holdUntil = settle.targets.reduce(
      (most, target) => Math.max(most, target.until ?? target.t),
      0,
    );
    const jointTargets: AvatarMotionTarget[] = [...positions].map(([joint, position]) => ({
      t: holdFrom,
      until: holdUntil,
      joint,
      position,
    }));
    return {
      label: `settle ${original.label}`,
      request: {
        prompt: settle.prompt,
        duration: settle.duration,
        targets: [...settle.targets, ...jointTargets],
        continueFrom: session,
        observed,
      },
      frame,
      expectedEnd: original.expectedEnd,
      events: [],
      outcome: original.outcome,
      settle,
      repair: true,
    };
  }

  private describeMiss(miss: ContactReport): Record<string, unknown> {
    return {
      end: miss.end,
      objectId: miss.objectId,
      distance: round(miss.distance),
      seconds: round(miss.seconds),
      actual: miss.actual.map((v) => round(v)),
      animated: miss.animated.map((v) => round(v)),
    };
  }

  /** The trace line for a planned action: the full stream request and, for a sit, the world inputs it was planned from. */
  private describePlan(
    action: SceneAction,
    plan: ActionPlan,
    world: PlanWorld,
    depth: number,
  ): Record<string, unknown> {
    const base = { action, depth, planType: plan.type };
    if (plan.type === 'skip') return { ...base, reason: plan.reason };
    if (plan.type === 'insert') return { ...base, inserted: plan.actions };
    const { stream } = plan;
    const seated = stream.outcome.posture === 'seated' ? stream.outcome.seat : null;
    return {
      ...base,
      label: stream.label,
      request: stream.request,
      frame: stream.frame,
      expectedEnd: stream.expectedEnd,
      outcome: stream.outcome,
      events: stream.events.map((event) => ({
        t: event.t,
        kind: event.kind,
        objectId: event.objectId,
        hand: event.hand,
      })),
      settle: stream.settle ?? null,
      ...(seated
        ? {
            sitWorld: {
              objectId: seated.objectId,
              seatGeometry: world.seatGeometry?.(seated.objectId) ?? null,
              restLegLengths: world.restLegLengths ?? null,
              frame: world.frame,
              restHipsHeight: world.restHipsHeight,
              hips: this.env?.hipsPosition?.() ?? null,
            },
          }
        : {}),
    };
  }

  private recordFailure(
    world: PlanWorld,
    label: string,
    missing: ContactReport[],
    blockers: Map<LimbEnd, string>,
  ): void {
    const nameOf = (id: string) =>
      world.room.objects.find((object) => object.id === id)?.name ?? id;
    for (const miss of missing) {
      const blocker = miss.objectId ?? blockers.get(miss.end);
      const text = `couldn't reach its ${LIMB_NAME[miss.end]} target${blocker ? ` (blocked by ${nameOf(blocker)})` : ''}`;
      console.warn(`[scene-actions] ${text}`);
      this.tr('failure', () => ({ label, text, end: miss.end, objectId: blocker ?? null }));
      this.failures.push({ text, at: this.now() });
      this.emit({ type: 'skipped', label: label, reason: text });
    }
  }

  // -- Streams --------------------------------------------------------------------------------

  private async runStream(
    planned: PlannedStream,
    generation: number,
    epoch: number,
  ): Promise<void> {
    // Only one avatar walks at a time; gestures, looks and in-place actions never wait.
    const occupancy = this.occupancy;
    let releaseWalk: (() => void) | null = null;
    if (occupancy && planned.request.path) {
      releaseWalk = await occupancy.acquireWalk();
      if (this.stale(generation, epoch)) {
        releaseWalk();
        this.syncClaims();
        return;
      }
    }
    try {
      await this.runStreamNow(planned, generation);
    } finally {
      releaseWalk?.();
    }
  }

  private async runStreamNow(planned: PlannedStream, generation: number): Promise<void> {
    const bridge = this.bridge;
    if (!bridge) return;
    const id = this.newId();
    const request = planned.request;
    const stream: RunningStream = {
      id,
      planned,
      interruptible:
        planned.outcome.posture === 'standing' &&
        planned.events.length === 0 &&
        request.continueFrom === undefined,
      enqueued: 0,
      finished: 0,
      generationEnded: false,
      failed: false,
      cancelled: false,
      pending: [...planned.events],
      timers: [],
      settled: false,
      done: deferred(),
    };
    this.streams.set(id, stream);
    this.env?.setStreamPlaying?.(true);
    // Getting up (or walking off) starts from the plain floor, so the seat fit eases out first.
    if (this.state.posture === 'seated' && !planned.repair) this.env?.clearSeat?.();
    else if (planned.outcome.posture === 'seated' && !planned.repair) {
      this.env?.approachSeat?.(planned.outcome.seat.objectId);
    }
    this.emit({ type: 'start', id, label: planned.label });
    this.tr('stream.start', () => ({
      streamId: id,
      label: planned.label,
      repair: planned.repair === true,
      interruptible: stream.interruptible,
      hasAvatarRest: bridge.avatarRest?.() !== undefined,
      request,
    }));

    const rest = bridge.avatarRest?.();
    let result: Promise<AvatarMotionStreamResult>;
    try {
      result = bridge.streamMotion({
        streamId: id,
        prompt: request.prompt,
        duration: request.duration,
        ...(rest ? { avatarRest: rest } : {}),
        ...(request.phases ? { phases: request.phases } : {}),
        ...(request.path ? { path: request.path } : {}),
        ...(request.targets ? { targets: request.targets } : {}),
        ...(request.continueFrom ? { continueFrom: request.continueFrom } : {}),
        ...(request.observed ? { observed: request.observed } : {}),
      });
    } catch (error) {
      result = Promise.reject(error);
    }
    result.then(
      (summary) => {
        stream.session = summary.session;
        this.generationEnded(stream, null, summary);
      },
      (error: unknown) => this.generationEnded(stream, error, null),
    );

    await stream.done.promise;
    if (generation === this.generation) {
      this.streams.delete(id);
      this.env?.setStreamPlaying?.(this.streams.size > 0);
    }
  }

  private generationEnded(
    stream: RunningStream,
    error: unknown,
    summary: AvatarMotionStreamResult | null,
  ): void {
    if (stream.settled || stream.generationEnded) return;
    stream.generationEnded = true;
    if (error && !stream.cancelled) {
      stream.failed = true;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[scene-actions] ${stream.planned.label} failed:`, message);
      this.tr('stream.error', () => ({
        streamId: stream.id,
        label: stream.planned.label,
        message,
        enqueued: stream.enqueued,
      }));
      this.emit({ type: 'failed', id: stream.id, message });
    } else if (summary) {
      this.tr('stream.done', () => ({
        streamId: stream.id,
        label: stream.planned.label,
        chunks: summary.chunks,
        session: summary.session ?? null,
      }));
      this.emit({
        type: 'done',
        id: stream.id,
        detail: `${summary.chunks} chunk${summary.chunks === 1 ? '' : 's'}`,
      });
    }
    if (stream.finished >= stream.enqueued) this.finalize(stream);
  }

  private chunkStarted(stream: RunningStream, start: number, length: number): void {
    if (stream.settled) return;
    for (const event of [...stream.pending]) {
      if (event.t >= start + length) continue;
      stream.pending.splice(stream.pending.indexOf(event), 1);
      const delayMs = Math.max(0, (event.t - start) * 1000);
      const scheduled: ScheduledEvent = { handle: undefined, event, fired: false };
      scheduled.handle = this.setTimer(() => {
        scheduled.fired = true;
        if (!stream.settled) this.fireEvent(event);
      }, delayMs);
      stream.timers.push(scheduled);
    }
  }

  private chunkEnded(stream: RunningStream): ClipEndAction {
    if (stream.settled) return undefined;
    stream.finished += 1;
    if (stream.generationEnded && stream.finished >= stream.enqueued) return this.finalize(stream);
    return undefined;
  }

  private fireEvent(event: StreamEvent): void {
    const env = this.env;
    if (!env) return;
    try {
      if (event.kind === 'attach') {
        if (env.attach(event.objectId, event.hand))
          this.state = { ...this.state, held: { objectId: event.objectId, hand: event.hand } };
        else console.warn(`[scene-actions] could not pick up ${event.objectId}`);
      } else {
        env.detach(event);
        this.state = { ...this.state, held: null };
      }
    } catch (error) {
      console.warn('[scene-actions] could not', event.kind, event.objectId, error);
    }
  }

  /** The stream has been generated and every clip of it has played (or was cancelled): bake and move on. */
  private finalize(stream: RunningStream): ClipEndAction {
    if (stream.settled) return undefined;
    stream.settled = true;
    const { planned } = stream;
    const played = stream.enqueued > 0;
    // Events that never got their moment (a short or cut-off stream) still happen, unless it failed.
    if (!stream.failed && !stream.cancelled) {
      for (const scheduled of stream.timers) if (!scheduled.fired) this.fireEvent(scheduled.event);
      for (const event of stream.pending) this.fireEvent(event);
    }
    this.clearTimers(stream);
    stream.pending = [];
    if (stream.cancelled) this.emit({ type: 'done', id: stream.id, detail: 'stopped' });

    let verdict: ClipEndAction;
    const env = this.env;
    if (env && played) {
      const endPose =
        stream.lastEndPose ?? (stream.cancelled || stream.failed ? undefined : planned.expectedEnd);
      const { outcome } = planned;
      const session = stream.failed || stream.cancelled ? undefined : stream.session;
      this.tr('stream.final', () => ({
        streamId: stream.id,
        label: planned.label,
        outcome,
        endPose: endPose ?? null,
        session: session ?? null,
        failed: stream.failed,
        cancelled: stream.cancelled,
        hips: env.hipsPosition?.() ?? null,
      }));
      if (planned.repair && !session) {
        // A failed settle stream leaves the avatar sitting as it was: the old session still stands up.
        console.warn('[scene-actions] the settle stream did not finish; the avatar stays seated');
        verdict = 'hold';
        this.syncClaims();
        stream.done.resolve();
        return verdict;
      }
      if (outcome.posture === 'seated' && !session) {
        console.warn('[scene-actions] sit did not finish cleanly; treating the avatar as standing');
      }
      if (outcome.posture === 'seated' && session) {
        this.state = { ...this.state, posture: 'seated', seat: { ...outcome.seat, session } };
        env.setSeat?.(outcome.seat.objectId);
        verdict = 'hold';
      } else {
        if (endPose) {
          env.setRootPose(bakedRootPose(planned.frame, endPose));
        } else {
          console.warn(
            '[scene-actions] the motion service reported no end pose; the avatar returns to where it started',
          );
        }
        this.state = { ...this.state, posture: 'standing', seat: undefined };
        env.clearSeat?.();
        verdict = 'release';
      }
    }
    this.syncClaims();
    stream.done.resolve();
    return verdict;
  }

  /** Between actions nothing is claimed beyond where the avatar sits and what it holds. */
  private syncClaims(): void {
    const occupancy = this.occupancy;
    if (!occupancy) return;
    try {
      occupancy.releaseSpot();
      occupancy.keepOnly({
        ...(this.state.posture === 'seated' && this.state.seat
          ? { seat: this.state.seat.objectId }
          : {}),
        ...(this.state.held ? { object: this.state.held.objectId } : {}),
      });
    } catch (error) {
      console.warn('[scene-actions] could not update the room claims', error);
    }
  }

  private cancelStream(stream: RunningStream): void {
    if (stream.cancelled) return;
    stream.cancelled = true;
    this.tr('stream.cancel', () => ({
      streamId: stream.id,
      label: stream.planned.label,
      enqueued: stream.enqueued,
      generationEnded: stream.generationEnded,
    }));
    if (!stream.generationEnded) {
      try {
        this.bridge?.cancelMotion?.(stream.id);
      } catch (error) {
        console.warn('[scene-actions] could not cancel the motion stream', error);
      }
    }
    // Nothing of this stream is playing yet: there is nothing to wait for.
    if (stream.enqueued === 0 && !stream.settled) {
      stream.generationEnded = true;
      this.finalize(stream);
    }
  }

  private clearTimers(stream: RunningStream): void {
    for (const scheduled of stream.timers) this.clearTimer(scheduled.handle);
    stream.timers = [];
  }

  private emit(activity: SceneActivity): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(activity);
      } catch (error) {
        console.error('[scene-actions] activity listener threw', error);
      }
    }
  }
}

function roundMm(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function describeAction(action: SceneAction): string {
  switch (action.kind) {
    case 'go':
    case 'look':
    case 'sit':
    case 'pick':
      return `${action.kind} ${action.objectId}`;
    case 'lookAtPoint':
      return `look at ${action.label ?? 'a point'}`;
    case 'put':
      return `put ${action.objectId} on ${action.surfaceId}`;
    default:
      return action.kind;
  }
}
