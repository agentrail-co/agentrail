// @vitest-environment jsdom
import posthog from 'posthog-js';
import { expect, it } from 'vitest';
import { posthogInitOptions } from './posthog';

const CALLBACK =
  '/integrations/callback/github?code=secret-code&state=secret-state&installation_id=secret-install&utm_source=newsletter';

// Fails if someone drops the masking or one of these names from it: the page
// address is on every event, and PostHog starts before the callback page can
// clean it.
it('masks what a vendor put on the address and keeps the campaign', () => {
  window.history.replaceState(null, '', CALLBACK);
  const events: unknown[] = [];
  posthog.init('phc_example', {
    ...posthogInitOptions(),
    advanced_disable_flags: true,
    capture_pageview: false,
    before_send: (event) => {
      events.push(event);
      return null;
    },
  });
  posthog.capture('$pageview');

  const sent = JSON.stringify(events);
  expect(sent).toContain('/integrations/callback/github?code=<masked>');
  expect(sent).toContain('utm_source=newsletter');
  expect(sent).not.toContain('secret-');
});

// Fails if someone drops the mask function: a replay lists the page's own
// load and every request, which PostHog's address masking does not cover.
it('masks them in the requests a replay lists', () => {
  const mask =
    posthogInitOptions().session_recording?.maskCapturedNetworkRequestFn;
  const request = {
    name: `https://app.example.com${CALLBACK}#top`,
    entryType: 'navigation',
    duration: 1,
    startTime: 0,
  };
  expect(mask?.(request as Parameters<typeof mask>[0])).toEqual({
    ...request,
    name: 'https://app.example.com/integrations/callback/github?code=<masked>&state=<masked>&installation_id=<masked>&utm_source=newsletter#top',
  });
});
