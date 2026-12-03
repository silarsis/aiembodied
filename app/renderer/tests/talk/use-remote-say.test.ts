import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TalkBridge } from '../../src/preload-api.js';
import { useRemoteSay } from '../../src/talk/use-remote-say.js';

type SayListener = Parameters<TalkBridge['onSay']>[0];

function talkBridge() {
  let listener: SayListener | null = null;
  const unsubscribe = vi.fn();
  const talk = {
    onSay: (next: SayListener) => {
      listener = next;
      return unsubscribe;
    },
  } as unknown as TalkBridge;
  return {
    talk,
    unsubscribe,
    say: (text: string) => listener?.({ text, from: 'person:cli', eventId: 'e1' }),
  };
}

describe('useRemoteSay', () => {
  it('sends a said line like a typed one', () => {
    const { talk, say } = talkBridge();
    const send = vi.fn().mockResolvedValue(true);
    renderHook(() => useRemoteSay(talk, send));
    say('Sage, what do you think?');
    expect(send).toHaveBeenCalledWith('Sage, what do you think?');
  });

  it('warns with the text when the line could not be sent', async () => {
    const { talk, say } = talkBridge();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    renderHook(() => useRemoteSay(talk, vi.fn().mockResolvedValue(false)));
    say('hello');
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(JSON.parse(String(warn.mock.calls[0]?.[1]))).toMatchObject({
      text: 'hello',
      eventId: 'e1',
    });
    warn.mockRestore();
  });

  it('listens to nothing without a bridge and stops on unmount', () => {
    const { talk, unsubscribe } = talkBridge();
    renderHook(() => useRemoteSay(undefined, vi.fn()));
    renderHook(() => useRemoteSay(talk, vi.fn())).unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });
});
