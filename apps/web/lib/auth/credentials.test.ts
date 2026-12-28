import { createLocalAuthApi } from '@agentrail/web-auth/local-api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { routes } from '../routes';
import { signInWithPassword, startSignUp } from './credentials';

class Redirected extends Error {
  constructor(readonly to: string) {
    super(`redirected to ${to}`);
  }
}

const mocks = vi.hoisted(() => ({
  login: vi.fn<() => Promise<void>>(),
  signInDestination: vi.fn<() => Promise<string>>(),
  consumeConnectReturn: vi.fn<() => Promise<string | null>>(),
}));

vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Redirected(to);
  },
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Redirected) throw error;
  },
}));
vi.mock('./adapter', () => ({
  localAuth: () => ({
    ...createLocalAuthApi('https://api.example.com'),
    login: mocks.login,
  }),
}));
vi.mock('./config.server', () => ({ authIsConfigured: () => true }));
vi.mock('./sign-in.server', () => ({
  signInDestination: mocks.signInDestination,
}));
vi.mock('../../features/connect/return.server', () => ({
  consumeConnectReturn: mocks.consumeConnectReturn,
}));
vi.mock('../../features/auth/reset-intent.server', () => ({}));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.signInDestination.mockResolvedValue(routes.home);
  mocks.consumeConnectReturn.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllGlobals());

it('only reports closed signup for the invitation-required refusal', async () => {
  const account = { email: 'pat@example.com', password: 'example-password' };
  const refusal = (code: string) =>
    Response.json(
      { code, message: 'Refused', requestId: 'request' },
      { status: 403 },
    );
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(refusal('SIGNUP_INVITATION_REQUIRED'))
      .mockResolvedValueOnce(refusal('FORBIDDEN')),
  );
  await expect(startSignUp(account)).resolves.toEqual({
    status: 'rejected',
    reason: 'invitation-required',
  });
  await expect(startSignUp(account)).rejects.toMatchObject({
    status: 403,
    code: 'FORBIDDEN',
  });
});

// Fails if signInWithPassword redirects a Server Action to the GET-only
// /connect/resume route handler instead of consuming the connect cookie and
// redirecting directly to /connect?request=...
it('consumes a pending connect cookie and redirects straight to /connect on sign-in', async () => {
  const pending = 'kO2t_Hn5yWq-3Lx8uPzR1';
  mocks.login.mockResolvedValue(undefined);
  mocks.signInDestination.mockResolvedValue(routes.resumeConnect);
  mocks.consumeConnectReturn.mockResolvedValue(pending);

  const attempt = signInWithPassword({
    email: 'pat@example.com',
    password: 'example-password',
    returnTo: routes.home,
  });

  await expect(attempt).rejects.toBeInstanceOf(Redirected);
  await expect(attempt).rejects.toMatchObject({ to: routes.connect(pending) });
  expect(mocks.consumeConnectReturn).toHaveBeenCalledOnce();
});
