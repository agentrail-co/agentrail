import type { ErrorOut, KoaContextWithOIDC } from 'oidc-provider';

import { usableAppName } from '../../ports/connected-app-auth-server.js';

/**
 * The pages the sign-in server renders itself: the CLI's code
 * pages, the page after it, and the error page. Plain HTML in the web app's
 * colours, with nothing loaded from elsewhere, and one line of script on the
 * code page.
 */

function escape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Sends the code page's form once. A second press would cancel the first
 * one's way to the approval, which already holds the code. Coming back to the
 * page allows another.
 */
const SEND_ONCE = `<script>
(function () {
  var sent = false;
  document.getElementById('op.deviceConfirmForm').addEventListener('submit', function (event) {
    if (sent) event.preventDefault();
    sent = true;
  });
  addEventListener('pageshow', function () { sent = false; });
})();
</script>`;

const STYLE = `
  :root { color-scheme: light dark; --bg: #ffffff; --fg: #0a0a0a; --muted: #6b6b6b; --line: #e5e5e5; --accent: #0a0a0a; --accent-fg: #ffffff; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0a0a0a; --fg: #fafafa; --muted: #a3a3a3; --line: #262626; --accent: #fafafa; --accent-fg: #0a0a0a; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font: 16px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; padding: 16px; }
  main { width: 100%; max-width: 420px; }
  h1 { font-size: 20px; margin: 0 0 8px; overflow-wrap: anywhere; }
  /* A paragraph of its own: bidi characters in the name stay in it. */
  bdi { display: inline-block; max-width: 100%; }
  p { margin: 0 0 16px; color: var(--muted); }
  .code { font: 600 24px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 2px; color: var(--fg); margin: 0 0 16px; }
  form input[type="text"] { width: 100%; font: inherit; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--fg); margin: 0 0 12px; text-transform: uppercase; }
  .actions { display: flex; gap: 8px; }
  button { font: inherit; padding: 10px 16px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: var(--fg); cursor: pointer; }
  button.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
  a { color: var(--fg); }
  .brand { font-weight: 600; margin: 0 0 24px; color: var(--fg); }
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escape(title)} · Agentrail</title>
<style>${STYLE}</style>
</head>
<body><main><p class="brand">Agentrail</p>${body}</main></body>
</html>`;
}

function send(ctx: KoaContextWithOIDC, html: string): void {
  ctx.type = 'html';
  ctx.set('cache-control', 'no-store');
  ctx.body = html;
}

const CODE_PAGE_TITLE = 'Sign in to the Agentrail CLI';

const ENDING_ERRORS: ReadonlySet<string> = new Set([
  'invalid_client',
  'invalid_target',
  'server_error',
]);

/** Why the code page is shown again, and whether another code can help. */
function codeProblemOf(
  ctx: KoaContextWithOIDC,
  out: ErrorOut | undefined,
  error: Error,
): { heading: string; text: string; asksForCode: boolean } {
  const again = { heading: CODE_PAGE_TITLE, asksForCode: true };
  // The library's own names for these (helpers/re_render_errors.js), which it
  // does not export.
  if (error.name === 'AbortedError') {
    return {
      heading: 'Sign-in cancelled.',
      text: 'The app was not connected. You can close this page.',
      asksForCode: false,
    };
  }
  // Nothing typed here can help: the app, what it asked for, or we failed.
  if (out !== undefined && ENDING_ERRORS.has(String(out.error))) {
    return {
      heading: 'This sign-in could not continue.',
      text: `${sentenceOf(out)} Run agentrail login again.`,
      asksForCode: false,
    };
  }
  // The page a finished sign-in ended on, opened again.
  if (ctx.oidc.route === 'device_resume') {
    return {
      heading: 'This sign-in has finished or expired.',
      text: 'If your terminal is still waiting, run agentrail login again.',
      asksForCode: false,
    };
  }
  switch (error.name) {
    case 'NoCodeError':
      return { ...again, text: 'Enter the code shown in your terminal.' };
    case 'AlreadyUsedError':
      return {
        ...again,
        text: 'That code has already been used. If your terminal is still waiting, run agentrail login again for a new one.',
      };
    case 'NotFoundError':
    case 'ExpiredError':
      return {
        ...again,
        text: 'That code was not found or has expired. Run agentrail login again for a new one.',
      };
    default:
      return {
        ...again,
        text: 'This page is out of date. Enter the code shown in your terminal again.',
      };
  }
}

/**
 * `/device` with no code: the person types the code their terminal shows. The
 * library also shows its every failure on the code pages through this one.
 */
export function userCodeInputPage(
  ctx: KoaContextWithOIDC,
  form: string,
  out?: ErrorOut,
  error?: Error,
): void {
  const { heading, text, asksForCode } =
    error === undefined
      ? {
          heading: CODE_PAGE_TITLE,
          text: 'Enter the code shown in your terminal.',
          asksForCode: true,
        }
      : codeProblemOf(ctx, out, error);
  let entry = `${form}
<div class="actions"><button class="primary" type="submit" form="op.deviceInputForm">Continue</button></div>`;
  // A failure in a browser without its session cookie: the library writes the
  // form's secret on a session it never stored, then throws on saving it
  // (helpers/initialize_app.js). Such a form could not be sent either, so the
  // person opens a fresh one, whose session the library does store. Its types
  // say every session has been.
  const session: { exp?: number } | undefined = ctx.oidc.session;
  if (error && session && session.exp === undefined) {
    Reflect.set(session, 'touched', false);
    entry = '<p><a href="/device">Enter the code again</a></p>';
  }
  send(
    ctx,
    page(
      CODE_PAGE_TITLE,
      `<h1>${heading}</h1>
<p>${text}</p>
${asksForCode ? entry : ''}`,
    ),
  );
}

interface DeviceClient {
  readonly clientId: string;
  readonly clientName?: string | undefined;
}

/**
 * An app other than the CLI, which gave itself its name. One the library read
 * from a metadata document also has the site that document is on.
 */
function otherApp(client: DeviceClient): { heading: string; note: string } {
  const site = URL.parse(client.clientId)?.host;
  const from =
    site === undefined ? '' : ` Its details come from ${escape(site)}.`;
  const name = usableAppName(client.clientName);
  return name === undefined
    ? {
        heading: 'an app',
        note: `The app gave no name Agentrail can show.${from}`,
      }
    : {
        heading: `an app calling itself <bdi>${escape(name)}</bdi>`,
        note: `The app chose this name. Agentrail has not checked it.${from}`,
      };
}

/**
 * `/device?user_code=…`: the guard against a code someone else started. Only
 * the CLI's own client is named as one Agentrail knows.
 */
export function userCodeConfirmPage(cliClientId: string) {
  return (
    ctx: KoaContextWithOIDC,
    form: string,
    client: DeviceClient,
    _deviceInfo: unknown,
    userCode: string,
  ): void => {
    const cli = client.clientId === cliClientId;
    const { heading, note } = cli
      ? { heading: 'Agentrail CLI', note: undefined }
      : otherApp(client);
    send(
      ctx,
      page(
        cli ? 'Sign in to Agentrail CLI' : 'Sign in to an app',
        `<h1>Sign in to ${heading} with this code?</h1>
<p class="code">${escape(userCode)}</p>
${note === undefined ? '' : `<p>${note}</p>\n`}<p>Continue only if you just started this sign-in yourself${cli ? ', as by running <code>agentrail login</code>' : ''}. Someone who sent you this link could otherwise use Agentrail as you.</p>
${form}
<div class="actions">
<button class="primary" autofocus type="submit" form="op.deviceConfirmForm">Continue</button>
<button type="submit" form="op.deviceConfirmForm" name="abort" value="yes">Cancel</button>
</div>
${SEND_ONCE}`,
      ),
    );
  };
}

export function successPage(ctx: KoaContextWithOIDC): void {
  send(
    ctx,
    page(
      'Signed in',
      `<h1>You're signed in.</h1><p>Go back to your terminal.</p>`,
    ),
  );
}

/** An error page for the bounce and finish routes, outside the library. */
export function errorDocument(message: string): string {
  return page(
    'Sign-in stopped',
    `<h1>This sign-in could not continue.</h1>
<p>${escape(message)}</p>
<p>Start again from your app.</p>`,
  );
}

/** What the library's error means, said to a person. */
function sentenceOf(out: ErrorOut): string {
  const description = String(out.error_description ?? '');
  switch (out.error) {
    case 'access_denied':
      return 'You declined to connect the app.';
    case 'invalid_client':
      return 'The app asking to connect is not one Agentrail recognises.';
    case 'invalid_target':
      return 'The app asked for a server Agentrail does not have.';
    case 'server_error':
      return 'Something went wrong on our side.';
    default:
      return /session|expired|cookie/iu.test(description)
        ? 'This sign-in has ended, or was started in another browser.'
        : "The app's sign-in request was not one Agentrail can accept.";
  }
}

/** The library's error, in a sentence a person can act on. */
export function errorPage(ctx: KoaContextWithOIDC, out: ErrorOut): void {
  send(
    ctx,
    page(
      'Sign-in stopped',
      `<h1>This sign-in could not continue.</h1>
<p>${escape(sentenceOf(out))}</p>
<p>Start again from your app.</p>`,
    ),
  );
}
