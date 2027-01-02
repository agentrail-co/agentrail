import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { get, request } from 'node:http';
import type { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { connect } from 'node:tls';
import { afterEach, expect, it, vi } from 'vitest';
import {
  credentialHeaders,
  startCredentialGateway,
} from '../../../src/adapters/docker-sandbox/credential-gateway.js';

const rules = [
  {
    host: 'example.com',
    pathPrefix: '/model/v1',
    headers: { 'x-api-key': 'synthetic-test-secret' },
  },
];

afterEach(() => {
  vi.useRealTimers();
});

it('adds a credential only to the configured HTTPS host and path subtree', () => {
  expect(
    credentialHeaders(rules, new URL('https://example.com/model/v1/chat')),
  ).toEqual(rules[0]?.headers);
  for (const address of [
    'https://example.com/model/v10/chat',
    'https://example.com/model/v1/../../report',
    'https://example.com.example.net/model/v1/chat',
    'http://example.com/model/v1/chat',
    'https://example.com:444/model/v1/chat',
  ])
    expect(credentialHeaders(rules, new URL(address))).toEqual({});
});

it('rejects use of a sandbox gateway without its disposable proxy identity', async () => {
  const gateway = await startCredentialGateway({
    rules,
    bindHost: '127.0.0.1',
    sandboxHost: '127.0.0.1',
  });
  try {
    const proxy = new URL(gateway.proxyUrl);
    proxy.username = '';
    proxy.password = '';
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get(proxy, { signal: AbortSignal.timeout(2_000) }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).once('error', reject);
    });
    expect(status).toBe(407);
  } finally {
    await gateway.close();
  }
});

// Fails if someone takes out the end date the gateway sets, leaving the
// library's own: a certificate made on 1 January has then already expired.
it('makes certificates that outlast the day on 1 January', async () => {
  const now = new Date('2027-01-01T12:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'], now });
  const gateway = await startCredentialGateway({
    rules,
    bindHost: '127.0.0.1',
    sandboxHost: '127.0.0.1',
  });
  try {
    const proxy = new URL(gateway.proxyUrl);
    const tunnel = request({
      host: proxy.hostname,
      port: proxy.port,
      method: 'CONNECT',
      path: 'example.com:443',
      headers: {
        'proxy-authorization': `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}`,
      },
    }).end();
    const [, socket] = (await once(tunnel, 'connect')) as [unknown, Socket];
    // The client does not trust the gateway's root and hangs up, but by then
    // the gateway has made the site's certificate and is saving it.
    const secure = connect({ socket, servername: 'example.com' });
    await expect(once(secure, 'secureConnect')).rejects.toThrow();

    const root = new X509Certificate(await readFile(gateway.caFile));
    const site = await vi.waitFor(
      async () =>
        new X509Certificate(
          await readFile(join(dirname(gateway.caFile), 'example.com.pem')),
        ),
    );
    const tomorrow = now.getTime() + 24 * 60 * 60 * 1000;
    expect(root.validToDate.getTime()).toBeGreaterThan(tomorrow);
    expect(site.validToDate.getTime()).toBeGreaterThan(tomorrow);
  } finally {
    await gateway.close();
  }
});
