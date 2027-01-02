import {
  POSTHOG_API_HOST,
  POSTHOG_ASSETS_HOST,
  POSTHOG_PROXY_PATH,
  posthogProjectKey,
} from './posthog';

/**
 * All that PostHog is sent of a request's headers. The browser adds this
 * app's cookies to every `/relay` call, the session among them, so a header
 * is named here before it leaves. `referer` is not: it is the page's whole
 * address, with what `posthogInitOptions` masks in the event itself.
 */
const FORWARDED_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'origin',
  'user-agent',
];

/** `fetch` has decoded the body, and PostHog sets no cookie on this address. */
const DROPPED_RESPONSE_HEADERS = [
  'connection',
  'content-encoding',
  'content-length',
  'set-cookie',
  'transfer-encoding',
];

const UPSTREAM_TIMEOUT_MS = 30_000;

/** Passes one `/relay/*` request on to PostHog, when analytics is on. */
export async function proxyAnalyticsRequest(
  request: Request,
): Promise<Response> {
  if (!posthogProjectKey()) return new Response('Not found', { status: 404 });

  const incoming = new URL(request.url);
  const path = incoming.pathname.slice(POSTHOG_PROXY_PATH.length);
  // Set on a URL and never joined as text, so no path can change the host.
  const target = new URL(
    /^\/(?:static|array)\//.test(path) ? POSTHOG_ASSETS_HOST : POSTHOG_API_HOST,
  );
  target.pathname = path;
  target.search = incoming.search;

  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // PostHog reads the visitor's country from it.
  const visitor = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (visitor) headers.set('x-forwarded-for', visitor);

  let upstream: Response;
  try {
    const init: RequestInit & { duplex: 'half' } = {
      method: request.method,
      headers,
      // Streamed, so a large body is never held in memory.
      body: request.body,
      duplex: 'half',
      cache: 'no-store',
      redirect: 'manual',
      // Not `request.signal`: a closing tab sends its last events and goes,
      // and they still have to arrive.
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    };
    upstream = await fetch(target, init);
  } catch (error) {
    // A tab that closed halfway through its upload; nobody reads this answer.
    if (request.signal.aborted) return new Response(null, { status: 499 });
    // `fetch` could not reach PostHog, or gave up on it. The browser retries.
    const unreachable =
      error instanceof TypeError ||
      (error instanceof DOMException && error.name === 'TimeoutError');
    if (!unreachable) throw error;
    console.warn('[analytics] PostHog did not answer', error);
    return new Response('Analytics is unreachable', { status: 502 });
  }

  const responseHeaders = new Headers(upstream.headers);
  for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name);
  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}
