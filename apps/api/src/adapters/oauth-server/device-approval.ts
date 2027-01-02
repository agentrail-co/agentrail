import type { KoaContextWithOIDC, Provider } from 'oidc-provider';

import { SIGN_IN_ROUTES } from '../../ports/connected-app-auth-server.js';
import { errorPage } from './pages.js';

/**
 * The way back to an approval from the code page. Confirming a code opens one
 * approval, and the library then takes that code for used
 * (actions/code_verification.js), so the same browser opening the link again,
 * or going back and pressing Continue again, was told that its code did not
 * exist while the terminal kept waiting. A cookie on the code page names the
 * approval, and the page goes there while it waits for that code. It grants
 * nothing: the approval still needs the library's own cookies and the person.
 */

const COOKIE = '_device_approval';
const APPROVAL_PATH = '/oauth/interaction/';

export interface DeviceApprovalOptions {
  readonly secureCookies: boolean;
  readonly codeLifetimeSeconds: number;
  /** The code a pending approval is for; undefined once it has ended. */
  readonly userCodeOf: (uid: string) => Promise<string | undefined>;
  readonly onServerError: (error: unknown) => void;
}

function normalized(userCode: string): string {
  return userCode.toUpperCase().replace(/\W/gu, '');
}

export function returnToDeviceApproval(
  provider: Pick<Provider, 'use'>,
  options: DeviceApprovalOptions,
): void {
  provider.use(async (ctx: KoaContextWithOIDC, next: () => Promise<void>) => {
    if (ctx.path !== SIGN_IN_ROUTES.code_verification) {
      await next();
      return;
    }
    // The routes read the body before the library does.
    const { body } = ctx.req as { body?: Buffer };
    const given =
      ctx.method === 'POST'
        ? new URLSearchParams(body?.toString('utf8')).get('user_code')
        : new URLSearchParams(ctx.querystring).get('user_code');
    const uid = ctx.cookies.get(COOKIE, { signed: true });
    if (given !== null && uid !== undefined) {
      let waitingFor: string | undefined;
      try {
        waitingFor = await options.userCodeOf(uid);
      } catch (error) {
        // The library's own error handler runs inside its routes, after this.
        options.onServerError(error);
        ctx.status = 500;
        errorPage(ctx, { error: 'server_error' });
        return;
      }
      if (
        waitingFor !== undefined &&
        normalized(waitingFor) === normalized(given)
      ) {
        ctx.redirect(`${APPROVAL_PATH}${uid}`);
        ctx.status = 303;
        return;
      }
    }

    await next();

    // Koa's types say a header is always a string; one not set is undefined.
    const location = ctx.response.get('location') as string | undefined;
    if (ctx.method === 'POST' && location?.startsWith(APPROVAL_PATH)) {
      ctx.cookies.set(COOKIE, location.slice(APPROVAL_PATH.length), {
        path: SIGN_IN_ROUTES.code_verification,
        maxAge: options.codeLifetimeSeconds * 1_000,
        httpOnly: true,
        sameSite: 'lax',
        secure: options.secureCookies,
        signed: true,
      });
    }
  });
}
