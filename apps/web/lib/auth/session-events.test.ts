// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { routes } from '../routes';
import { leaveSession, resumeSession } from './session-events';

afterEach(() => {
  vi.unstubAllGlobals();
  resumeSession();
});

// Fails if someone sends an app's approval away when the session changes in
// another tab: the approval is lost and the app waits until its sign-in ends.
it.each([
  { page: routes.connectPage, reloads: 1, leaves: 0 },
  { page: '/home', reloads: 0, leaves: 1 },
])('on $page, reloads $reloads and leaves $leaves', (expected) => {
  const reload = vi.fn();
  const replace = vi.fn();
  vi.stubGlobal('location', { pathname: expected.page, reload, replace });

  leaveSession(routes.login);

  expect(reload).toHaveBeenCalledTimes(expected.reloads);
  expect(replace).toHaveBeenCalledTimes(expected.leaves);
});
