import type { KoaContextWithOIDC } from 'oidc-provider';
import { expect, it, vi } from 'vitest';

import { returnToDeviceApproval } from '../../../src/adapters/oauth-server/device-approval.js';

// Fails if someone lets a failed read escape the way back to an approval,
// which runs outside the library's error handler: nothing would report it, and
// the person would see bare text.
it('reports an approval it could not look up, and answers with the error page', async () => {
  const failure = new Error('the store is down');
  const onServerError = vi.fn();
  let handle: (
    ctx: KoaContextWithOIDC,
    next: () => Promise<void>,
  ) => Promise<void> = () => Promise.reject(new Error('nothing registered'));
  returnToDeviceApproval(
    {
      use: (middleware: typeof handle) => {
        handle = middleware;
      },
    } as unknown as Parameters<typeof returnToDeviceApproval>[0],
    {
      secureCookies: true,
      codeLifetimeSeconds: 600,
      userCodeOf: () => Promise.reject(failure),
      onServerError,
    },
  );
  const answer = {
    path: '/device',
    method: 'GET',
    querystring: 'user_code=BCDF-GHJK',
    req: {},
    cookies: { get: () => 'pending' },
    set: vi.fn(),
    status: 404,
    body: '',
  };

  await handle(answer as unknown as KoaContextWithOIDC, () =>
    Promise.reject(new Error('went on to the library')),
  );

  expect(answer.status).toBe(500);
  expect(answer.body).toContain('Something went wrong on our side.');
  expect(onServerError).toHaveBeenCalledExactlyOnceWith(failure);
});
