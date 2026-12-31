import {
  POSTHOG_API_HOST,
  POSTHOG_ASSETS_HOST,
  POSTHOG_PROXY_PATH,
  posthogProjectKey,
} from './posthog';

/**
 * All that PostHog is sent of a request's headers. The browser adds this
 * app's cookies to every `/relay` call, the session among them, so a header
 * is named here before it leaves.
 */
const FORWARDED_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'origin',
  'referer',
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

/** Passes one `/relay/*` request on to PostHog, when analytics is on. */
export async function proxyAnalyticsRequest(
  request: Request,
): Promise<Response> {
  if (!posthogProjectKey()) return new Response('Not found', { status: 404 });

  const incoming = new URL(request.url);
  const path = incoming.pathname.slice(POSTHOG_PROXY_PATH.length);
  const host = /^\/(?:static|array)\//.test(path)
    ? POSTHOG_ASSETS_HOST
    : POSTHOG_API_HOST;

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
    // Not tied to `request.signal`: a closing tab sends its last events and
    // goes, and they still have to arrive.
    upstream = await fetch(`${host}${path}${incoming.search}`, {
      method: request.method,
      headers,
      ...(request.method === 'POST'
        ? { body: await request.arrayBuffer() }
        : {}),
      cache: 'no-store',
      redirect: 'manual',
    });
  } catch (error) {
    // What `fetch` throws when it cannot reach PostHog; the browser retries.
    if (!(error instanceof TypeError)) throw error;
    return new Response('Analytics is unreachable', { status: 502 });
  }

  const responseHeaders = new Headers(upstream.headers);
  for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name);
  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}
