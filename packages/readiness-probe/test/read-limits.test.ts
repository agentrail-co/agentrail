import type {
  AgentReadinessReadLimits,
  Observation,
} from '@agentrail/readiness-contracts';
import { expect, it } from 'vitest';
import { collectAudit } from '../src/audit.js';
import { SITE, siteOf } from './support/site.js';

const PAGES = Array.from({ length: 40 }, (_, n) => `/p/${String(n)}`);
const PAGE = `<!doctype html><title>Page</title><p>${'word '.repeat(2_000)}</p>`;
const NO_LIMIT = { pages: 1e9, evidenceBytes: 1e9, sitemapUrls: 1e9 };

/** A site of 40 pages of about 10 KB each, all listed in its sitemap. */
async function scan(limits?: AgentReadinessReadLimits) {
  const context = siteOf({
    '/robots.txt': ['text/plain', 'User-agent: *\nAllow: /\n'],
    '/': ['text/html', '<!doctype html><title>Example</title>'],
    '/llms.txt': ['text/plain', '# Example\n'],
    '/openapi.json': [
      'application/json',
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Example', version: '1' },
        paths: {},
      }),
    ],
    '/sitemap.xml': [
      'application/xml',
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${PAGES.map(
        (path) => `<url><loc>${SITE}${path}</loc></url>`,
      ).join('')}</urlset>`,
    ],
    ...Object.fromEntries(
      PAGES.map((path) => [path, ['text/html', PAGE] as const]),
    ),
  })(60_000, limits);
  const observations = await collectAudit(
    [{ id: 'website', kind: 'website', url: `${SITE}/` }],
    context,
  );
  const read = (o: Observation) => o.response.status === 200;
  const paths = new Set(
    observations.filter(read).map((o) => new URL(o.requestedUrl).pathname),
  );
  return {
    pages: PAGES.filter((path) => paths.has(path)).length,
    files: [
      '/robots.txt',
      '/',
      '/llms.txt',
      '/sitemap.xml',
      '/openapi.json',
    ].filter((path) => paths.has(path)),
    reached: context.allowance?.reached,
    unread: observations
      .map((o) => o.reasonCode)
      .filter((reason) => reason === 'collection.limit_exhausted').length,
  };
}

const EVERY_FILE = [
  '/robots.txt',
  '/',
  '/llms.txt',
  '/sitemap.xml',
  '/openapi.json',
];

it.each<
  [string, Partial<AgentReadinessReadLimits>, { min: number; max: number }]
>([
  // The entry page and the five pages a company's facts live on are pages too.
  ['pages', { pages: 16 }, { min: 10, max: 10 }],
  // The entry page spends it: the files read after it are read all the same.
  ['a single page', { pages: 1 }, { min: 0, max: 0 }],
  // Four pages are read at once, so up to three more end after the limit.
  ['evidence', { evidenceBytes: 150_000 }, { min: 1, max: 20 }],
  ['sitemap addresses', { sitemapUrls: 12 }, { min: 12, max: 12 }],
])(
  'ends the crawl at the limit on %s, with every file the score rests on read',
  async (_, limit, expected) => {
    // Fails if someone stops counting what a scan reads (a large site then
    // runs the collector out of memory), or lets a limit cut what is read
    // before the crawl (the site is then scored on files nobody asked for).
    const cut = await scan({ ...NO_LIMIT, ...limit });
    expect(cut.pages).toBeGreaterThanOrEqual(expected.min);
    expect(cut.pages).toBeLessThanOrEqual(expected.max);
    expect(cut.files).toEqual(EVERY_FILE);
    expect(cut.reached).toBe(true);
  },
);

it('reads the whole site when nothing limits it, and does not say it was cut when no limit left anything unread', async () => {
  // Fails if someone bounds a scan that was given no limits (a workspace's),
  // or reports a limit a scan never reached.
  expect(await scan()).toEqual({
    pages: PAGES.length,
    files: EVERY_FILE,
    reached: undefined,
    unread: 0,
  });
  expect(await scan(NO_LIMIT)).toEqual({
    pages: PAGES.length,
    files: EVERY_FILE,
    reached: false,
    unread: 0,
  });
});
