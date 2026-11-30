export interface PushToTalkStatus {
  /** The accelerator asked for; empty when push-to-talk is off. */
  shortcut: string;
  registered: boolean;
  /** Why the key could not be registered (usually another app already holds it). */
  error?: string;
}

/** The push-to-talk key was pressed (sent from the main process). */
export interface TalkTriggerEvent {
  source: 'shortcut';
  timestamp: number;
}

/** A line someone sent to be said as if Kevin typed it (a `person.say` event). */
export interface RemoteSayEvent {
  text: string;
  /** The producer, `kind:id`. */
  from: string;
  eventId: string;
}
