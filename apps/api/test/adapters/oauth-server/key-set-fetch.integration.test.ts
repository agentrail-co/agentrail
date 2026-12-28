import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createKeySetFetch } from '../../../src/adapters/oauth-server/key-set-fetch.js';

/** An app's site, and how often each of its addresses was asked. */
const hits = new Map<string, number>();
const asked = (path: string) => hits.get(path) ?? 0;
/** Answers the site has not finished sending. */
let open: Set<ServerResponse>;
let server: ReturnType<typeof createServer>;
let origin: string;

function sendWithoutEnd(response: ServerResponse) {
  const chunk = Buffer.alloc(16 * 1024, ' ');
  const more = () => {
    while (!response.destroyed && response.write(chunk));
  };
  response.on('drain', more);
  more();
}

beforeEach(async () => {
  hits.clear();
  const sending = new Set<ServerResponse>();
  open = sending;
  server = createServer((request, response) => {
    const path = request.url ?? '/';
    hits.set(path, asked(path) + 1);
    sending.add(response);
    response.on('close', () => sending.delete(response));
    if (path === '/moved') {
      response.writeHead(302, { location: '/keys' }).end();
    } else if (path === '/failing') {
      sendWithoutEnd(response.writeHead(503));
    } else if (path === '/endless') {
      sendWithoutEnd(response);
    } else {
      void setTimeout(20).then(() =>
        response
          .writeHead(200, { 'cache-control': 'max-age=600' })
          .end('{"keys":[]}'),
      );
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterEach(async () => {
  server.closeAllConnections();
  server.close();
  await once(server, 'close');
});

describe('the sign-in server’s read of an app’s key set', () => {
  // Fails if someone reads the key set again for each request that needs it,
  // keeps it past a minute, or keeps a failure as long as an answer.
  it('asks one address once a minute, and once in ten seconds while it fails', async () => {
    let now = 0;
    const read = createKeySetFetch({ now: () => now });
    const keys = async () => (await read(`${origin}/keys`)).text();
    const failing = async () => (await read(`${origin}/failing`)).status;

    expect(await Promise.all([keys(), keys(), keys()])).toEqual(
      Array.from({ length: 3 }, () => '{"keys":[]}'),
    );
    expect(await failing()).toBe(503);
    now = 9_999;
    expect(await failing()).toBe(503);
    expect(asked('/failing')).toBe(1);
    now = 10_000;
    await failing();
    expect(asked('/failing')).toBe(2);
    now = 59_999;
    await keys();
    expect(asked('/keys')).toBe(1);
    now = 60_000;
    // The library reads how long the keys stay good from their headers.
    const again = await read(`${origin}/keys`);
    expect(again.headers.get('cache-control')).toBe('max-age=600');
    expect(asked('/keys')).toBe(2);
  });

  // Fails if someone follows a redirect, which would take the keys from an
  // address the app did not name, or reads an answer however long it is.
  it.each(['/moved', '/endless'])(
    'takes no keys from %s, and asks it once',
    async (path) => {
      const read = createKeySetFetch({ now: () => 0 });
      const signal = AbortSignal.timeout(2_500);
      for (let index = 0; index < 2; index += 1) {
        await expect(read(`${origin}${path}`, { signal })).rejects.toThrow(
          path === '/moved' ? 'fetch failed' : 'larger than 65536 bytes',
        );
      }
      expect(asked(path)).toBe(1);
      expect(asked('/keys')).toBe(0);
    },
  );

  // Fails if someone reads the page that comes with a refusal, so one longer
  // than a key set may be reads as another error, or leaves it half sent.
  it('keeps only the status of an answer other than 200', async () => {
    const read = createKeySetFetch({ now: () => 0 });
    expect((await read(`${origin}/failing`)).status).toBe(503);
    await expect.poll(() => open.size).toBe(0);
  });

  // Fails if someone drops the library's own settings from the request: its
  // dispatcher refuses private addresses, and its signal ends a slow read.
  it('sends the library’s dispatcher and signal, and follows no redirect', async () => {
    const send = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json({ keys: [] })),
    );
    const settings = {
      dispatcher: { name: 'refuses private addresses' },
      signal: AbortSignal.timeout(2_500),
    };
    const address = 'https://agent.example.com/jwks.json';
    await createKeySetFetch({ now: () => 0, fetch: send })(
      address,
      settings as unknown as RequestInit,
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(address, {
      ...settings,
      redirect: 'error',
    });
    expect(send.mock.calls[0]?.[1]?.signal).toBe(settings.signal);
  });

  // Fails if someone remembers a client's metadata document here, or reads it
  // by the key set's rules: the library keeps documents, and refuses their
  // redirects, itself.
  it('leaves a metadata document’s fetch as the library made it', async () => {
    const read = createKeySetFetch({ now: () => 0 });
    for (let index = 0; index < 2; index += 1) {
      const answer = await read(`${origin}/moved`, { redirect: 'manual' });
      expect(answer.status).toBe(302);
    }
    expect(asked('/moved')).toBe(2);
  });
});
