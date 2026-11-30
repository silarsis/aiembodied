/**
 * Lets a person or a tool type a line for Kevin: a `person.say` event on the switchboard, addressed to this PC's
 * place (`scene:<place id>`), is pushed to the main window, whose typed prompt path (floor routing, transcript,
 * speech) handles it as if Kevin had pressed Enter and typed it. Nothing here starts a turn.
 */
import type { SwitchboardBus } from '../switchboard/bus.js';
import type { SwitchboardEvent } from '../switchboard/types.js';
import type { RemoteSayEvent } from '../shared/talk/types.js';

const SAY_TEXT_LIMIT = 4000;

type Logger = { warn: (message: string, data?: Record<string, unknown>) => void };

export interface RemoteSayOptions {
  /** Null when the app has no bus; saying from outside is then unavailable. */
  bus: SwitchboardBus | null;
  placeId: string;
  /** Sends to the main window; false when there is none. */
  send: (channel: string, payload: RemoteSayEvent) => boolean;
  logger: Logger;
}

/** Returns a function that stops listening. */
export function startRemoteSay(options: RemoteSayOptions): () => void {
  const { bus, placeId, send, logger } = options;
  if (!bus) {
    logger.warn('person.say is unavailable: the app has no switchboard bus');
    return () => undefined;
  }
  return bus.subscribe({
    actor: null,
    to: [`scene:${placeId}`],
    types: ['person.say'],
    onEvent: (event) => {
      const text = sayText(event);
      if (text === null) {
        logger.warn('person.say dropped: payload.text must be a non-empty string', {
          eventId: event.id,
        });
        return;
      }
      const from = `${event.producer.kind}:${event.producer.id}`;
      if (!send('talk:say', { text, from, eventId: event.id }))
        logger.warn('person.say dropped: no main window', { eventId: event.id });
    },
  });
}

function sayText(event: SwitchboardEvent): string | null {
  const text = event.payload.text;
  if (typeof text !== 'string') return null;
  const trimmed = text.trim().slice(0, SAY_TEXT_LIMIT);
  return trimmed || null;
}
