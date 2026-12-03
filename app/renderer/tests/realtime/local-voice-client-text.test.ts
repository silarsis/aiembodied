import { describe, expect, it, vi } from 'vitest';
import { createFakeMicNode, fakeAudioWorklet, micNodeOf } from './fake-mic.js';
import { LocalVoiceClient } from '../../src/realtime/local-voice-client.js';
import type { LocalVoiceBridge } from '../../src/preload-api.js';
import type { LocalVoiceEvent } from '../../../main/src/shared/local-voice/types.js';

const SAMPLE_RATE = 16000;

function createFakeContext() {
  const processor = createFakeMicNode();
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } });
  const context = {
    sampleRate: SAMPLE_RATE,
    currentTime: 0,
    destination: {},
    resume: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    createMediaStreamSource: vi.fn(node),
    audioWorklet: fakeAudioWorklet(),
    micNode: processor,
    createGain: vi.fn(node),
    createMediaStreamDestination: vi.fn(() => ({ ...node(), stream: {} as MediaStream })),
    decodeAudioData: vi.fn(async () => ({ duration: 0.01 })),
    createBufferSource: vi.fn(() => ({
      ...node(),
      buffer: null,
      start: vi.fn(),
      stop: vi.fn(),
      onended: null,
    })),
  };
  return { context: context as unknown as AudioContext, processor };
}

function createBridge(overrides: Partial<LocalVoiceBridge> = {}) {
  let listener: ((event: LocalVoiceEvent) => void) | null = null;
  const bridge: LocalVoiceBridge = {
    getStatus: vi.fn(async () => ({
      llm: { available: true, baseUrl: 'http://llm' },
      speech: { available: true, ready: true, error: null },
    })) as unknown as LocalVoiceBridge['getStatus'],
    transcribe: vi.fn(async () => ({
      text: 'Hey Jarvis, what time is it?',
    })) as unknown as LocalVoiceBridge['transcribe'],
    respond: vi.fn(async (request: { requestId: string }) => {
      listener?.({
        type: 'sentence',
        requestId: request.requestId,
        text: 'It is noon.',
        wav: new Uint8Array([1]),
      } as LocalVoiceEvent);
      return { text: 'It is noon.', cancelled: false };
    }) as unknown as LocalVoiceBridge['respond'],
    cancel: vi.fn(async () => undefined),
    resetHistory: vi.fn(async () => undefined),
    onEvent: vi.fn((next: (event: LocalVoiceEvent) => void) => {
      listener = next;
      return () => {
        listener = null;
      };
    }),
    ...overrides,
  };
  return bridge;
}

describe('LocalVoiceClient typed text', () => {
  async function setup(bridge = createBridge()) {
    const { context } = createFakeContext();
    const client = new LocalVoiceClient({
      getBridge: () => bridge,
      wakePhrase: 'Hey Jarvis',
      createAudioContext: () => context,
      createMicCaptureNode: micNodeOf,
    });
    return { client, bridge };
  }

  it('runs a turn from typed text without transcribing', async () => {
    const { client, bridge } = await setup();
    await client.connect({ inputStream: {} as MediaStream });
    expect(await client.sendText('  what time is it?  ')).toBe(true);
    expect(bridge.transcribe).not.toHaveBeenCalled();
    expect(bridge.respond).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(bridge.respond).mock.calls[0])).toContain('what time is it?');
  });

  it('does nothing when the text is empty', async () => {
    const { client, bridge } = await setup();
    expect(await client.sendText('   ')).toBe(false);
    await client.connect({ inputStream: {} as MediaStream });
    expect(await client.sendText('   ')).toBe(false);
    expect(bridge.respond).not.toHaveBeenCalled();
  });

  it('answers typed text out loud with no conversation running, and never opens the microphone', async () => {
    const bridge = createBridge();
    const { context } = createFakeContext();
    const statuses: string[] = [];
    const phases: string[] = [];
    const transcripts: string[] = [];
    const createMicCaptureNode = vi.fn(micNodeOf);
    const client = new LocalVoiceClient({
      getBridge: () => bridge,
      wakePhrase: 'Hey Jarvis',
      createAudioContext: () => context,
      createMicCaptureNode,
      callbacks: {
        onStateChange: (state) => statuses.push(state.status),
        onActivity: (activity) => phases.push(activity.phase),
        onAssistantTranscript: (text) => transcripts.push(text),
      },
    });

    expect(await client.sendText('what time is it?')).toBe(true);

    expect(bridge.respond).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(bridge.respond).mock.calls[0])).toContain('what time is it?');
    expect(transcripts).toEqual(['It is noon.']);
    expect(createMicCaptureNode).not.toHaveBeenCalled();
    expect(vi.mocked(context.createMediaStreamSource)).not.toHaveBeenCalled();
    expect(statuses).not.toContain('connected');
    expect(phases).not.toContain('listening');
    expect(phases.at(-1)).toBe('off');
    expect(vi.mocked(context.close)).toHaveBeenCalled();
  });

  it('turns a typed line away while a turn is running with no conversation', async () => {
    let finish: () => void = () => undefined;
    const bridge = createBridge({
      respond: vi.fn(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ text: '', cancelled: false });
          }),
      ) as unknown as LocalVoiceBridge['respond'],
    });
    const { client } = await setup(bridge);
    const first = client.sendText('first');
    await vi.waitFor(() => expect(bridge.respond).toHaveBeenCalledTimes(1));
    expect(await client.sendText('second')).toBe(false);
    finish();
    expect(await first).toBe(true);
    expect(bridge.respond).toHaveBeenCalledTimes(1);
  });

  it('reports how long a typed turn took to start playing, with no transcript step', async () => {
    const bridge = createBridge();
    const { context } = createFakeContext();
    let clock = 1000;
    const timings: unknown[] = [];
    const client = new LocalVoiceClient({
      getBridge: () => bridge,
      wakePhrase: 'Hey Jarvis',
      createAudioContext: () => context,
      createMicCaptureNode: micNodeOf,
      now: () => (clock += 50),
      callbacks: { onTurnTiming: (timing) => timings.push(timing) },
    });
    await client.connect({ inputStream: {} as MediaStream });
    await client.sendText('what time is it?');
    expect(timings).toHaveLength(1);
    const timing = timings[0] as {
      transcriptMs: number | null;
      firstAudioMs: number | null;
      playbackMs: number;
    };
    expect(timing.transcriptMs).toBeNull();
    expect(timing.firstAudioMs).toBeGreaterThan(0);
    expect(timing.playbackMs).toBeGreaterThan(timing.firstAudioMs as number);
  });
});
