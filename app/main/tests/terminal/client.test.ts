import { describe, expect, it } from 'vitest';
import { MirageClient } from '../../src/terminal/client.js';

/** A daemon slow only to create a workspace (`delayMs`), giving up when the caller aborts. */
function slowDaemon(delayMs: number): typeof fetch {
  return (input, init) =>
    new Promise<Response>((resolve, reject) => {
      const url = String(input);
      const creating = init?.method === 'POST' && url.endsWith('/v1/workspaces');
      const timer = setTimeout(
        () => {
          if (init?.method === 'GET' && url.endsWith('/v1/workspaces/aiembodied')) {
            resolve(new Response(JSON.stringify({ status: 'running' }), { status: 200 }));
          } else {
            resolve(new Response('{}', { status: 201 }));
          }
        },
        creating ? delayMs : 0,
      );
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(init.signal?.reason);
      });
    });
}

describe('the Mirage client', () => {
  it('gives creating the workspace longer than other calls, since 1Password is read then', async () => {
    const client = new MirageClient({
      baseUrl: 'http://mirage.test',
      token: 'token',
      fetchFn: slowDaemon(60),
      timeoutMs: 20,
      workspaceTimeoutMs: 500,
    });
    await expect(client.createOrReplaceWorkspace('aiembodied', {})).resolves.toMatchObject({
      replaced: false,
    });
  });

  it('still times out a workspace create that outlasts its own limit', async () => {
    const client = new MirageClient({
      baseUrl: 'http://mirage.test',
      token: 'token',
      fetchFn: slowDaemon(200),
      timeoutMs: 1000,
      workspaceTimeoutMs: 20,
    });
    await expect(client.createOrReplaceWorkspace('aiembodied', {})).rejects.toThrow(
      /Could not create the workspace: Mirage did not answer/,
    );
  });
});
