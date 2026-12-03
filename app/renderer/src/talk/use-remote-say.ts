import { useEffect } from 'react';
import type { TalkBridge } from '../preload-api.js';

/**
 * A line sent from outside (a `person.say` event) goes through the same send as the typed prompt, so floor routing,
 * transcript and speech are unchanged. A line that could not start a turn is logged so a tester can find it.
 */
export function useRemoteSay(
  talk: TalkBridge | undefined,
  send: (text: string) => Promise<boolean>,
): void {
  useEffect(() => {
    if (!talk) return undefined;
    return talk.onSay(({ text, from, eventId }) => {
      // The main log gets only the console message's text, so details go in as JSON, not as an object.
      console.info('[talk] Remote say', JSON.stringify({ from, eventId }));
      send(text).then(
        (started) => {
          if (!started)
            console.warn('[talk] Remote say was not sent', JSON.stringify({ text, from, eventId }));
        },
        (error: unknown) =>
          console.warn(
            '[talk] Remote say failed',
            JSON.stringify({ text, from, eventId, error: String(error) }),
          ),
      );
    });
  }, [talk, send]);
}
