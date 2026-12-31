import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createConnectedAppAuthServer } from '../../../src/adapters/oauth-server/provider.js';
import type {
  ConnectedAppAuthRecordStore,
  StoredAuthRecord,
} from '../../../src/ports/connected-app-auth-server.js';

/**
 * The library's sign-out step, over HTTP as a browser reaches it. Only
 * sessions are stored: nothing here signs in.
 */

const unused = () => Promise.reject(new Error('not used by a sign-out'));

describe('the sign-in server’s sign-out step', () => {
  const sessions = new Map<string, StoredAuthRecord>();
  const onServerError = vi.fn();
  let storeFailure: Error | undefined;
  let origin: string;
  let close: () => Promise<void>;

  beforeEach(async () => {
    sessions.clear();
    onServerError.mockClear();
    storeFailure = undefined;
    const http = createServer();
    await new Promise<void>((resolve) =>
      http.listen(0, '127.0.0.1', () => resolve()),
    );
    origin = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
    const store: ConnectedAppAuthRecordStore = {
      upsert: ({ idHash, payload }) => {
        sessions.set(idHash.toString('hex'), { payload, consumedAt: null });
        return Promise.resolve();
      },
      find: (_kind, idHash) =>
        storeFailure
          ? Promise.reject(storeFailure)
          : Promise.resolve(sessions.get(idHash.toString('hex'))),
      destroy: (_kind, idHash) => {
        sessions.delete(idHash.toString('hex'));
        return Promise.resolve();
      },
      findSessionByUid: unused,
      findDeviceByUserCode: unused,
      consume: unused,
      destroyGrant: unused,
      renewClient: unused,
      recordDevicePoll: unused,
    };
    const { privateKey } = await generateKeyPair('ES256', {
      extractable: true,
    });
    const server = createConnectedAppAuthServer({
      resource: `${origin}/mcp`,
      readOnlyResource: `${origin}/mcp/readonly`,
      cliClientId: 'client_01CLITEST',
      signingKey: {
        ...(await exportJWK(privateKey)),
        kty: 'EC',
        kid: 'test-key',
        use: 'sig',
        alg: 'ES256',
      },
      cookieKeys: ['k'.repeat(32)],
      store,
      switchPolicy: { requireConnected: unused, externalAuthOrgIdFor: unused },
      onGrantRevoked: unused,
      onServerError,
      now: () => new Date(),
    });
    http.on('request', (request, response) => {
      void server.handle(request, response);
    });
    close = () =>
      new Promise<void>((resolve, reject) =>
        http.close((error) => (error ? reject(error) : resolve())),
      );
  });
  afterEach(() => close());

  /** Opens the code page: the browser's cookies, and its form's token. */
  async function openCodePage() {
    const page = await fetch(`${origin}/device`);
    const token = /name="xsrf" value="([^"]+)"/u.exec(await page.text())?.[1];
    if (token === undefined) throw new Error('the code page has no form token');
    const cookie = page.headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ');
    return { cookie, token };
  }

  const confirmSignOut = (cookie: string, token: string) =>
    fetch(`${origin}/session/end/confirm`, {
      method: 'POST',
      headers: { cookie, accept: 'text/html' },
      body: new URLSearchParams({ xsrf: token, logout: 'yes' }),
      redirect: 'manual',
    });

  // Fails if someone lets the code page's token reach the sign-out step: it
  // ends the session, then fails with a 500 on a page that is not mounted.
  it('refuses the code page’s token, and keeps the session', async () => {
    const { cookie, token } = await openCodePage();

    const answer = await confirmSignOut(cookie, token);

    expect(answer.status).toBe(400);
    expect(await answer.text()).toContain('not one Agentrail can accept');
    expect(sessions.size).toBe(1);
    expect(onServerError).not.toHaveBeenCalled();
  });

  // Fails if someone refuses every sign-out: a sign-in resumed in a browser
  // whose session holds another account goes through this step and back.
  it('still signs out for a sign-in that resumes with another account', async () => {
    const { cookie, token } = await openCodePage();
    const back = `${origin}/oauth/authorize/pending`;
    for (const [id, record] of sessions)
      sessions.set(id, {
        ...record,
        payload: {
          ...record.payload,
          // What the library's resume writes before it posts here.
          state: { secret: token, postLogoutRedirectUri: back },
        },
      });

    const answer = await confirmSignOut(cookie, token);

    expect(answer.status).toBe(303);
    expect(answer.headers.get('location')).toBe(back);
    expect(sessions.size).toBe(0);
  });

  // Fails if someone lets a failed session read escape the check, which runs
  // outside the library's error handler: nothing would report it, and the
  // person would see bare text.
  it('reports a session it could not read, and answers with the error page', async () => {
    const { cookie, token } = await openCodePage();
    storeFailure = new Error('the store is down');

    const answer = await confirmSignOut(cookie, token);

    expect(answer.status).toBe(500);
    expect(await answer.text()).toContain('Something went wrong on our side.');
    expect(onServerError).toHaveBeenCalledExactlyOnceWith(storeFailure);
  });
});
