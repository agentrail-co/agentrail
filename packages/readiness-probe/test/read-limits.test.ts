import type {
  AgentReadinessReadLimits,
  Observation,
} from '@agentrail/readiness-contracts';
import { expect, it } from 'vitest';
import { collectAudit } from '../src/audit.js';
import { SITE, siteOf } from './support/site.js';

const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, n) => `/p/${String(from + n)}`);
const PAGES = range(0, 40);
const PAGE = `<!doctype html><title>Page</title><p>${'word '.repeat(2_000)}</p>`;
const NO_LIMIT = { pages: 1e9, evidenceBytes: 1e9, sitemapUrls: 1e9 };
const OPENAPI = JSON.stringify({
  openapi: '3.1.0',
  info: { title: 'Example', version: '1' },
  paths: {},
});
const sitemap = (paths: readonly string[]) =>
  [
    'application/xml',
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths
      .map((path) => `<url><loc>${SITE}${path}</loc></url>`)
      .join('')}</urlset>`,
  ] as const;

const OTHER = 'https://company.example.com';
const MOVED = ['/about', '/contact', '/developers', '/pricing'];
/** What the checks ask for by its address. */
const ASKED_FOR = [
  '/robots.txt',
  '/',
  '/sitemap.xml',
  '/llms.txt',
  '/openapi.json',
  '/about',
  '/contact',
  '/developers',
  '/pricing',
  '/privacy',
];

/**
 * A site of 40 pages of about 10 KB each. Half are in its sitemap, a quarter
 * in a sitemap its homepage links as a page, a quarter in one only robots.txt
 * names. The homepage also links 30 addresses robots.txt refuses, and five
 * that redirect to one of them.
 */
async function scan(limits?: AgentReadinessReadLimits) {
  const refused = Array.from({ length: 30 }, (_, n) => `/account/${String(n)}`);
  const redirecting = Array.from({ length: 5 }, (_, n) => `/go/${String(n)}`);
  const context = siteOf({
    '/robots.txt': [
      'text/plain',
      `User-agent: *\nDisallow: /account/\nSitemap: ${SITE}/z/named.xml\n`,
    ],
    '/': [
      'text/html',
      `<!doctype html><title>Example</title>${[
        ...refused,
        ...redirecting,
        '/linked.xml',
      ]
        .map((path) => `<a href="${path}">Link</a>`)
        .join('')}`,
    ],
    '/llms.txt': ['text/plain', '# Example\n'],
    '/openapi.json': ['application/json', OPENAPI],
    // Four of the company pages are on another host, whose robots.txt names a
    // root file: that file waits before the fifth.
    ...Object.fromEntries(
      MOVED.flatMap((path): [string, readonly [string, string]][] => [
        [path, ['redirect', OTHER + path] as const],
        [
          OTHER + path,
          [
            'text/html',
            `<!doctype html><title>Company</title><link rel="service-desc" href="${SITE}/late.json">`,
          ] as const,
        ],
      ]),
    ),
    [`${OTHER}/robots.txt`]: ['text/plain', `Schemamap: ${OTHER}/schema.txt\n`],
    [`${OTHER}/schema.txt`]: ['text/plain', 'schema'],
    '/privacy': ['text/html', '<!doctype html><title>Privacy</title>'],
    '/late.json': ['application/json', OPENAPI],
    ...Object.fromEntries(
      redirecting.map((path) => [
        path,
        ['redirect', `${SITE}/account/0`] as const,
      ]),
    ),
    '/sitemap.xml': sitemap(range(0, 20)),
    '/linked.xml': sitemap(range(20, 30)),
    '/z/named.xml': sitemap(range(30, 40)),
    ...Object.fromEntries(
      PAGES.map((path) => [path, ['text/html', PAGE] as const]),
    ),
  })(60_000, limits);
  const observations = await collectAudit(
    [{ id: 'website', kind: 'website', url: `${SITE}/` }],
    context,
  );
  const paths = new Set(
    observations
      .filter((o: Observation) => o.response.status === 200)
      .map((o) => new URL(o.requestedUrl).pathname),
  );
  return {
    pages: PAGES.filter((path) => paths.has(path)).length,
    missing: ASKED_FOR.filter((path) => !paths.has(path)),
    late: paths.has('/late.json'),
    namedSitemap: paths.has('/z/named.xml'),
    reached: context.allowance?.reached,
  };
}

it.each<
  [
    string,
    Partial<AgentReadinessReadLimits>,
    { pages: readonly [number, number]; late: boolean; namedSitemap?: boolean },
  ]
>([
  // The homepage, the five company pages, the linked sitemap and the five
  // addresses that redirect are pages too; the 30 refused ones are not.
  ['pages', { pages: 22 }, { pages: [10, 10], late: true }],
  ['a single page', { pages: 1 }, { pages: [0, 0], late: true }],
  // Four pages are read at once, so up to three more end after the limit.
  ['evidence', { evidenceBytes: 150_000 }, { pages: [1, 20], late: false }],
  // Spent before the crawl begins.
  ['a byte of evidence', { evidenceBytes: 1 }, { pages: [0, 0], late: false }],
  // Whichever way a sitemap was found; one not yet read is left.
  [
    'sitemap addresses',
    { sitemapUrls: 12 },
    { pages: [12, 12], late: true, namedSitemap: false },
  ],
  [
    'sitemap addresses past the first',
    { sitemapUrls: 25 },
    { pages: [25, 25], late: true },
  ],
])(
  'ends the crawl at the limit on %s, with everything the checks ask for by its address read',
  async (_, limit, expected) => {
    // Fails if someone stops counting what a scan reads (a large site then
    // runs the collector out of memory), counts what it did not, or lets a
    // limit cut what the checks ask for by its address: a page never opened
    // is then judged missing.
    const cut = await scan({ ...NO_LIMIT, ...limit });
    expect(cut.missing).toEqual([]);
    expect(cut.pages).toBeGreaterThanOrEqual(expected.pages[0]);
    expect(cut.pages).toBeLessThanOrEqual(expected.pages[1]);
    expect(cut.late).toBe(expected.late);
    if (expected.namedSitemap !== undefined)
      expect(cut.namedSitemap).toBe(expected.namedSitemap);
    expect(cut.reached).toBe(true);
  },
);

it('reads the whole site when nothing limits it, and does not say a limit was reached when none was', async () => {
  // Fails if someone bounds a scan that was given no limits (a workspace's),
  // or reports a limit no scan came near.
  const whole = {
    pages: PAGES.length,
    missing: [],
    late: true,
    namedSitemap: true,
  };
  expect(await scan()).toEqual({ ...whole, reached: undefined });
  expect(await scan(NO_LIMIT)).toEqual({ ...whole, reached: false });
});
