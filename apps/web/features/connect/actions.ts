'use server';
import { redirect } from 'next/navigation';
import { withSession } from '@edition/auth-adapter';
import { clearSession } from '../../lib/auth/actions';
import { routes } from '../../lib/routes';
import { connectRequestIdSchema, rememberConnectReturn } from './return.server';

/**
 * Each way off the approval page keeps the approval to come back to
 * (`/connect/resume`). The page binds the pending sign-in's id; anything else
 * a caller sends is refused before it is sealed.
 */
async function remember(request: unknown) {
  const parsed = connectRequestIdSchema.safeParse(request);
  if (!parsed.success) redirect(routes.home);
  await rememberConnectReturn(parsed.data);
}

/**
 * A session the API refuses can still be in this browser's cookie, and the
 * sign-in pages send anyone with one back into the product.
 */
async function dropRefusedSession() {
  if ((await withSession()).user) await clearSession();
}

export async function connectSignIn(request: unknown) {
  await remember(request);
  await dropRefusedSession();
  redirect(routes.login);
}

export async function connectSignUp(request: unknown) {
  await remember(request);
  await dropRefusedSession();
  redirect(routes.signup);
}

/** No organization yet: the usual setup, invite-code gate included, then back. */
export async function connectSetUp(request: unknown) {
  await remember(request);
  redirect(routes.home);
}

/** The browser opens sign-in itself (`endSessionFromBrowser`). */
export async function connectChangeAccount(request: unknown) {
  await remember(request);
  await clearSession();
  return true;
}
