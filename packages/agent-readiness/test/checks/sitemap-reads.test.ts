import type { Observation } from '@agentrail/readiness-contracts';
import type * as saxes from 'saxes';
import { expect, it, vi } from 'vitest';
import { evaluateFamily } from '../support/families.js';

const parsers = vi.hoisted(() => ({ made: 0 }));
// The XML parser as it is, counted.
vi.mock('saxes', async (original) => {
  const actual = await original<typeof saxes>();
  class SaxesParser extends actual.SaxesParser {
    constructor(options?: saxes.SaxesOptions) {
      super(options);
      parsers.made++;
    }
  }
  return { ...actual, SaxesParser };
});

const SITE = 'https://example.com';

it('parses a sitemap once to judge a site of many pages', () => {
  // Fails if someone parses the scan's sitemaps again for each check, or each
  // record, that asks about them: a site with 29 large sitemaps then took
  // longer to score than it took to read.
  const observation = (
    path: string,
    type: string,
    text: string,
  ): Observation => ({
    id: path,
    attemptId: 'scan',
    resourceId: path,
    surfaceIds: ['website'],
    requestedUrl: SITE + path,
    finalUrl: SITE + path,
    capturedAt: '2026-01-01T00:00:00.000Z',
    kind: 'http',
    request: { method: 'GET', headers: [], bodySha256: null },
    response: {
      status: 200,
      headers: [{ name: 'content-type', value: type }],
      text,
    },
    state: 'complete',
    reasonCode: null,
    payload: null,
  });
  const [finding] = evaluateFamily('sitemap', {
    schemaVersion: 1,
    collectionVersion: 'test',
    referenceTime: '2026-01-01T00:00:00.000Z',
    surfaces: [{ id: 'website', kind: 'website', url: `${SITE}/` }],
    observations: [
      observation(
        '/sitemap.xml',
        'application/xml',
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE}/</loc></url></urlset>`,
      ),
      ...Array.from({ length: 50 }, (_, n) =>
        observation(`/p/${String(n)}`, 'text/html', '<title>Example</title>'),
      ),
    ],
  });
  expect(finding?.outcome).toBe('pass');
  expect(parsers.made).toBe(1);
});
