import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from '../../app/relay/[...path]/route';

const upstream = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_example');
  vi.stubGlobal('fetch', upstream);
  upstream.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// Fails if someone forwards the request's headers as they came, as a Next
// rewrite does: the session cookie and any bearer token would reach PostHog.
it('sends PostHog the event and none of our credentials', async () => {
  upstream.mockResolvedValue(
    new Response('{"status":1}', {
      headers: {
        'content-type': 'application/json',
        'set-cookie': 'vendor=1; Path=/',
      },
    }),
  );

  const response = await POST(
    new Request('https://app.example.com/relay/i/v0/e/?ip=1', {
      method: 'POST',
      headers: {
        authorization: 'Bearer example',
        'content-type': 'text/plain',
        cookie: 'wos-session=example',
        origin: 'https://app.example.com',
        'user-agent': 'Example/1.0',
        'x-forwarded-for': '203.0.113.7, 10.0.0.1',
        'x-vercel-oidc-token': 'example',
      },
      body: 'event',
    }),
  );

  const [target, init] = upstream.mock.calls[0] ?? [];
  expect(target).toBe('https://us.i.posthog.com/i/v0/e/?ip=1');
  expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
    'content-type': 'text/plain',
    origin: 'https://app.example.com',
    'user-agent': 'Example/1.0',
    'x-forwarded-for': '203.0.113.7',
  });
  expect(await new Response(init?.body).text()).toBe('event');
  expect(await response.json()).toEqual({ status: 1 });
  expect(response.headers.has('set-cookie')).toBe(false);
});

// Fails if someone sends every path to one host: the recorder's script is
// only on PostHog's asset host, and replays stop without it.
it('fetches scripts from the asset host', async () => {
  upstream.mockResolvedValue(new Response('script'));
  await GET(new Request('https://app.example.com/relay/static/recorder.js'));
  expect(upstream.mock.calls[0]?.[0]).toBe(
    'https://us-assets.i.posthog.com/static/recorder.js',
  );
});

// Fails if someone drops the key check, which would leave a self-hosted
// install passing anyone's requests on to PostHog.
it('passes nothing on when analytics is off', async () => {
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');
  const response = await GET(
    new Request('https://app.example.com/relay/static/recorder.js'),
  );
  expect(response.status).toBe(404);
  expect(upstream).not.toHaveBeenCalled();
});
