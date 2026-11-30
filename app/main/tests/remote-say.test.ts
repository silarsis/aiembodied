import { describe, expect, it, vi } from 'vitest';
import { LocalOnlyBus } from '../src/switchboard/bus.js';
import { startRemoteSay } from '../src/talk/remote-say.js';

async function setup(send = vi.fn(() => true)) {
  let serial = 0;
  const bus = new LocalOnlyBus(() => `evt${++serial}`);
  const logger = { warn: vi.fn() };
  const stop = startRemoteSay({ bus, placeId: 'home', send, logger });
  const say = async (to: string, payload: Record<string, unknown>) => {
    bus.publish({
      type: 'person.say',
      producer: { kind: 'person', id: 'cli' },
      to: [to as `scene:${string}`],
      payload,
    });
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { bus, logger, send, stop, say };
}

describe('startRemoteSay', () => {
  it('pushes a line addressed to this place to the window', async () => {
    const { send, say } = await setup();
    await say('scene:home', { text: '  Sage, what do you think?  ' });
    expect(send).toHaveBeenCalledWith('talk:say', {
      text: 'Sage, what do you think?',
      from: 'person:cli',
      eventId: 'evt1',
    });
  });

  it('ignores lines for another place', async () => {
    const { send, say } = await setup();
    await say('scene:kitchen', { text: 'hello' });
    expect(send).not.toHaveBeenCalled();
  });

  it('drops and warns about a payload without text', async () => {
    const { send, logger, say } = await setup();
    await say('scene:home', { text: '   ' });
    await say('scene:home', { text: 4 });
    expect(send).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[0]?.[1]).toEqual({ eventId: 'evt1' });
  });

  it('caps very long lines', async () => {
    const { send, say } = await setup();
    await say('scene:home', { text: 'a'.repeat(4050) });
    expect(send.mock.calls[0]?.[1].text).toHaveLength(4000);
  });

  it('warns when there is no window to send to', async () => {
    const { logger, say } = await setup(vi.fn(() => false));
    await say('scene:home', { text: 'hello' });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no main window'), {
      eventId: 'evt1',
    });
  });

  it('stops listening when told to', async () => {
    const { send, stop, say } = await setup();
    stop();
    await say('scene:home', { text: 'hello' });
    expect(send).not.toHaveBeenCalled();
  });
});
