'use client';
import { unstable_rethrow } from 'next/navigation';
import { resetProductAnalytics } from '../analytics/client';
import { routes } from '../routes';
import { clearSession } from './actions';
import { blockSession, notifySessionChange } from './session-events';

/**
 * Ends the session through `end`, then opens sign-in as a new document. A soft
 * navigation would keep this page's `retired` flag, which refuses every
 * request, so the next person to sign in would be told their session ended.
 * `end` answers false when it kept the session: the page then opens again and
 * says why, and no other tab is told of a change.
 */
export async function endSessionFromBrowser(end: () => Promise<boolean>) {
  blockSession();
  let ended = true;
  try {
    ended = await end();
    if (ended) window.location.replace(routes.login);
    else window.location.reload();
  } catch (error) {
    // A sign-out that another site finishes redirects there itself.
    unstable_rethrow(error);
    // The page it opens cannot say why; the browser's error reporting can.
    reportError(error);
    // Not `retireSession`: an app's approval would only open again, still
    // signed in, and say nothing of the failure.
    window.location.replace(routes.authError);
  } finally {
    if (ended) {
      resetProductAnalytics();
      notifySessionChange('session-invalidated');
    }
  }
}

export async function signOutFromBrowser() {
  await endSessionFromBrowser(async () => {
    await clearSession();
    return true;
  });
}
