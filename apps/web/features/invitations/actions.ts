'use server';
import { redirect } from 'next/navigation';
import { clearSession } from '../../lib/auth/actions';
import { routes } from '../../lib/routes';
import { readInvitation } from './intent.server';
export async function invitationSignIn() {
  if (!(await readInvitation())) redirect(routes.acceptInvitation);
  redirect(routes.login);
}
export async function invitationSignUp() {
  if (!(await readInvitation())) redirect(routes.acceptInvitation);
  redirect(routes.signup);
}
/**
 * The browser opens the next page itself (`endSessionFromBrowser`). Once the
 * invitation's cookie has ended, nobody is signed out for it.
 */
export async function invitationChangeAccount() {
  if (!(await readInvitation())) return false;
  await clearSession();
  return true;
}
