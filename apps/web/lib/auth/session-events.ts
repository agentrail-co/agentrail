'use client';
import { routes } from '../routes';

export const sessionChannel = 'argus-session-context';
export const sessionRetiredEvent = 'argus-session-retired';
export const sessionResumedEvent = 'argus-session-resumed';
export type SessionChange = 'organization-changed' | 'session-invalidated';

export function notifySessionChange(change: SessionChange) {
  const channel = new BroadcastChannel(sessionChannel);
  channel.postMessage(change);
  channel.close();
}

let retired = false;
export function isSessionRetired() {
  return retired;
}

export function blockSession() {
  retired = true;
  window.dispatchEvent(new Event(sessionRetiredEvent));
}

export function resumeSession() {
  retired = false;
  window.dispatchEvent(new Event(sessionResumedEvent));
}

/**
 * Leaves a page whose session changed. An app's approval opens again instead:
 * it works in no current organization, and it asks someone signed out to sign
 * in and brings them back, where leaving would lose it while the app waits.
 */
export function leaveSession(destination: string) {
  blockSession();
  if (window.location.pathname === routes.connectPage) window.location.reload();
  else window.location.replace(destination);
}

export function retireSession() {
  leaveSession(routes.authError);
}
