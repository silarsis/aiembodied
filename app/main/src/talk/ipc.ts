import { PushToTalkShortcut } from './push-to-talk.js';
import type { HandleIpc } from '../ipc/handle-ipc.js';
import { startRemoteSay, type RemoteSayOptions } from './remote-say.js';

export interface TalkIpcOptions {
  handle: HandleIpc;
  pushToTalk: PushToTalkShortcut;
  remoteSay: RemoteSayOptions;
}

export function registerTalkIpc(options: TalkIpcOptions): void {
  const { handle, pushToTalk, remoteSay } = options;

  handle('talk:get-shortcut-status', () => pushToTalk.getStatus());
  startRemoteSay(remoteSay);
}
