import { beforeEach, expect, it, vi } from 'vitest';
import {
  connectChangeAccount,
  connectSignIn,
} from '../../features/connect/actions';
import { invitationChangeAccount } from '../../features/invitations/actions';

class Redirected extends Error {
  constructor(readonly to: string) {
    super(`redirected to ${to}`);
  }
}

const mocks = vi.hoisted(() => ({
  steps: [] as string[],
  user: null as { id: string } | null,
  invitation: null as string | null,
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Redirected(to);
  },
}));
vi.mock('@edition/auth-adapter', () => ({
  withSession: () => Promise.resolve({ user: mocks.user }),
  webAuth: () => ({
    logout: () => {
      mocks.steps.push('session ended');
      return Promise.resolve();
    },
  }),
}));
vi.mock('@edition/auth-config.server', () => ({
  authIsConfigured: () => true,
}));
vi.mock('../../features/connect/return.server', async () => {
  const { connectRequestParamsSchema } = await import('@agentrail/contracts');
  return {
    connectRequestIdSchema: connectRequestParamsSchema.shape.uid,
    rememberConnectReturn: () => {
      mocks.steps.push('approval kept');
      return Promise.resolve();
    },
  };
});
vi.mock('../../features/invitations/intent.server', () => ({
  readInvitation: () => Promise.resolve(mocks.invitation),
}));

const pending = 'kO2t_Hn5yWq-3Lx8uPzR1';

beforeEach(() => {
  mocks.steps = [];
  mocks.user = { id: 'user' };
  mocks.invitation = null;
});

// Fails if someone redirects from these actions: Next then moves the page
// without loading a new one, and it refuses every request of the next session.
it('leaves the way to sign-in to the browser when an account changes', async () => {
  mocks.invitation = 'token';

  await expect(connectChangeAccount(pending)).resolves.toBe(true);
  await expect(invitationChangeAccount()).resolves.toBe(true);
  expect(mocks.steps).toEqual([
    'approval kept',
    'session ended',
    'session ended',
  ]);
});

// Fails if someone signs a person out for an invitation that has ended.
it('keeps the session when the invitation has ended', async () => {
  await expect(invitationChangeAccount()).resolves.toBe(false);
  expect(mocks.steps).toEqual([]);
});

// Fails if someone sends a person to sign in with a session the API refuses
// still in their cookie: the sign-in page sends them back into the product.
it.each([
  ['a refused session', { id: 'user' }, ['approval kept', 'session ended']],
  ['no session', null, ['approval kept']],
])('signs in from an approval with %s', async (_with, user, steps) => {
  mocks.user = user;

  await expect(connectSignIn(pending)).rejects.toMatchObject({ to: '/login' });
  expect(mocks.steps).toEqual(steps);
});
