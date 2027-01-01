// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReauthenticateButton } from '../../features/auth/reauthenticate-button';
import { resumeSession } from '../../lib/auth/session-events';
import { button, prepareDom, render, settle } from '../support/render';

const actions = vi.hoisted(() => ({
  clearSession: vi.fn<() => Promise<void>>(),
  reauthenticate: vi.fn(() => Promise.resolve('/')),
}));
vi.mock('../../lib/auth/actions', () => actions);
vi.mock('../../lib/analytics/client', () => ({
  resetProductAnalytics: vi.fn(),
}));

prepareDom();
afterEach(() => {
  resumeSession();
  vi.unstubAllGlobals();
});

// Fails if someone sends a person whose session the API refused anywhere
// before that session ended: its cookie takes them back to the same refusal.
it('ends the refused session, then opens sign-in', async () => {
  const ending = Promise.withResolvers<void>();
  actions.clearSession.mockReturnValue(ending.promise);
  const opened = vi.fn();
  vi.stubGlobal('location', { pathname: '/', assign: opened, replace: opened });
  const { container } = await render(<ReauthenticateButton />);

  act(() => button(container, 'Sign in').click());
  await settle();
  expect(actions.clearSession).toHaveBeenCalledOnce();
  expect(opened).not.toHaveBeenCalled();

  ending.resolve();
  await settle();
  expect(opened.mock.calls).toEqual([['/login']]);
});
