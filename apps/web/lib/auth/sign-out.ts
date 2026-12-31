'use client';
import { unstable_rethrow } from 'next/navigation';
import { resetProductAnalytics } from '../analytics/client';
import { routes } from '../routes';
import { clearSession } from './actions';
import {
  blockSession,
  notifySessionChange,
  retireSession,
} from './session-events';

/**
 * Ends the session through `end`, then opens sign-in as a new document. A soft
 * navigation would keep this page's `retired` flag, which refuses every
 * request, so the next person to sign in would be told their session ended.
 */
export async function endSessionFromBrowser(end: () => Promise<void>) {
  blockSession();
  resetProductAnalytics();
  try {
    await end();
    window.location.replace(routes.login);
  } catch (error) {
    unstable_rethrow(error);
    retireSession();
  } finally {
    notifySessionChange('session-invalidated');
  }
}

export async function signOutFromBrowser() {
  await endSessionFromBrowser(clearSession);
}
