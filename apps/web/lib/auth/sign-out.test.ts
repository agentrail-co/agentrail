// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  clearSession: vi.fn(),
  resetProductAnalytics: vi.fn(),
}));

vi.mock('./actions', () => ({
  clearSession: mocks.clearSession,
}));

vi.mock('../analytics/client', () => ({
  resetProductAnalytics: mocks.resetProductAnalytics,
}));

import { endSessionFromBrowser, signOutFromBrowser } from './sign-out';
import { isSessionRetired, resumeSession } from './session-events';

describe('signOutFromBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resumeSession();
  });

  it('clears the session without a soft redirect and hard-replaces to /login', async () => {
    mocks.clearSession.mockResolvedValue(undefined);
    const replace = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { replace },
    });
    const postMessage = vi.fn();
    const close = vi.fn();
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        postMessage = postMessage;
        close = close;
      },
    );

    await signOutFromBrowser();

    expect(isSessionRetired()).toBe(true);
    expect(mocks.resetProductAnalytics).toHaveBeenCalledTimes(1);
    expect(mocks.clearSession).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith('/login');
    expect(postMessage).toHaveBeenCalledWith('session-invalidated');
    expect(close).toHaveBeenCalledTimes(1);
  });

  // Fails if someone tells the other tabs, or leaves this page refusing every
  // request, when the session was kept; or hides a sign-out that failed.
  it.each([
    {
      when: 'kept the session',
      end: () => Promise.resolve(false),
      reloads: 1,
      opened: [],
      told: 0,
      reported: [],
    },
    {
      when: 'failed',
      end: () => Promise.reject(new Error('the API did not answer')),
      reloads: 0,
      opened: [['/auth/error']],
      told: 1,
      reported: [[new Error('the API did not answer')]],
    },
  ])('opens a new document when ending the session $when', async (row) => {
    const replace = vi.fn();
    const reload = vi.fn();
    vi.stubGlobal('location', { pathname: '/connect', replace, reload });
    const reported = vi.fn();
    vi.stubGlobal('reportError', reported);
    const postMessage = vi.fn();
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        postMessage = postMessage;
        close = vi.fn();
      },
    );

    await endSessionFromBrowser(row.end);

    expect(reload).toHaveBeenCalledTimes(row.reloads);
    expect(replace.mock.calls).toEqual(row.opened);
    expect(postMessage).toHaveBeenCalledTimes(row.told);
    expect(reported.mock.calls).toEqual(row.reported);
  });
});
