import * as engine from '@agentrail/agent-readiness';
import type { Observation } from '@agentrail/readiness-contracts';
import { expect, it, vi } from 'vitest';
import { CrawlSession } from '../src/crawl.js';
import { collectMetadataGraph } from '../src/protocols/metadata-graph.js';
import { createContext, type Network } from '../src/types.js';
import { hostedUrlPolicy } from '../src/url-policy.js';
import { WorkQueue } from '../src/work-queue.js';

// The engine as it is, its reading of a description's references countable.
vi.mock('@agentrail/agent-readiness', async (original) => {
  const actual = await original<typeof engine>();
  return { ...actual, inspectReferences: vi.fn(actual.inspectReferences) };
});

/**
 * How long past its deadline a scan's caller waits before it ends the scan
 * and loses it. While the scan sorts what is left to read, nothing else runs:
 * neither the deadline's timer nor the signal that asks it to stop.
 */
const GRACE_MS = 30_000;
const SITE = 'https://example.com';

/** A site answered from memory: a path's type and body, or a 404. */
function siteOf(files: Readonly<Record<string, readonly [string, string]>>) {
  const network: Network = {
    fetch: (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const file = files[url.pathname];
      return Promise.resolve(
        file
          ? new Response(file[1], { headers: { 'content-type': file[0] } })
          : new Response('Not found', { status: 404 }),
      );
    },
    lookup: () => Promise.resolve(['93.184.216.34']),
    dnsServer: { address: '127.0.0.1', port: 9 },
  };
  return (budgetMs: number) =>
    createContext({
      scanId: '00000000-0000-4000-8000-000000000001',
      referenceTime: '2026-01-01T00:00:00.000Z',
      deadlineAt: Date.now() + budgetMs,
      pageConcurrency: 4,
      network,
      urlPolicy: hostedUrlPolicy,
      record: () => undefined,
      stage: () => undefined,
    });
}

const SITEMAP = 'http://www.sitemaps.org/schemas/sitemap/0.9';

it(
  'ends at its deadline on a site whose sitemaps list 160,000 pages',
  { timeout: 300_000 },
  async () => {
    // Fails if someone looks for a found address by walking the queue: each
    // of the four sitemaps then takes longer to add than the one before.
    const sitemap = (n: number) =>
      `<urlset xmlns="${SITEMAP}">${Array.from(
        { length: 40_000 },
        (_, i) =>
          `<url><loc>${SITE}/places/${String(n)}/${String(i)}</loc></url>`,
      ).join('')}</urlset>`;
    const context = siteOf({
      '/': ['text/html', '<!doctype html><title>Example</title>'],
      '/sitemap.xml': [
        'application/xml',
        `<sitemapindex xmlns="${SITEMAP}">${[1, 2, 3, 4]
          .map(
            (n) => `<sitemap><loc>${SITE}/s/${String(n)}.xml</loc></sitemap>`,
          )
          .join('')}</sitemapindex>`,
      ],
      ...Object.fromEntries(
        [1, 2, 3, 4].map((n) => [
          `/s/${String(n)}.xml`,
          ['application/xml', sitemap(n)] as const,
        ]),
      ),
    })(10_000);

    const kept = await new CrawlSession(
      [{ id: 'website', kind: 'website', url: `${SITE}/` }],
      context,
    ).run();

    expect(Date.now() - context.deadlineAt).toBeLessThan(GRACE_MS);
    // The sitemaps were read, so their pages were what was left to sort.
    expect(
      kept.filter(
        (o) =>
          o.requestedUrl.startsWith(`${SITE}/s/`) && o.state === 'complete',
      ),
    ).toHaveLength(4);
    expect(
      kept.some(
        (o) =>
          o.requestedUrl.startsWith(`${SITE}/places/`) &&
          o.response.status === 404,
      ),
    ).toBe(true);
  },
);

it(
  'reads what an API description refers to again only when a new file was read, and follows each file once for each page that links it',
  { timeout: 60_000 },
  async () => {
    // Fails if someone follows a description's references again, for every
    // page that links it, at every pass: what is left to read then grows with
    // the square of the pages, and a scan that has read its whole site is
    // still sorting it when its caller ends it. Fails too if someone expands
    // the whole description again for each page that links it.
    const queued = vi.spyOn(WorkQueue.prototype, 'add');
    const files = Array.from(
      { length: 12 },
      (_, n) => `/schemas/${String(n)}.json`,
    );
    const context = siteOf({
      '/openapi.json': [
        'application/json',
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'Example', version: '1' },
          paths: {},
          components: {
            schemas: Object.fromEntries(
              files.map((path, n) => [`S${String(n)}`, { $ref: SITE + path }]),
            ),
          },
        }),
      ],
      ...Object.fromEntries(
        files.map((path) => [
          path,
          ['application/json', JSON.stringify({ type: 'object' })] as const,
        ]),
      ),
    })(20_000);
    const pages = Array.from({ length: 60 }, (_, n): Observation => ({
      id: `page-${String(n)}`,
      attemptId: context.scanId,
      resourceId: `page-${String(n)}`,
      surfaceIds: ['website'],
      requestedUrl: `${SITE}/pages/${String(n)}`,
      finalUrl: `${SITE}/pages/${String(n)}`,
      capturedAt: context.referenceTime,
      kind: 'http',
      request: { method: 'GET', headers: [], bodySha256: null },
      response: {
        status: 200,
        headers: [
          { name: 'content-type', value: 'text/plain' },
          {
            name: 'link',
            value: `<${SITE}/openapi.json>; rel="service-desc"`,
          },
        ],
        text: 'A page.',
      },
      state: 'complete',
      reasonCode: null,
      payload: null,
    }));

    const { observations } = await collectMetadataGraph(pages, context, {
      surfaceUrls: [`${SITE}/`],
    });

    const links = files.length * pages.length;
    const toFile = (url: string) => files.includes(new URL(url).pathname);
    expect(
      queued.mock.calls.filter(([item]) =>
        toFile((item as { input: { url: string } }).input.url),
      ),
    ).toHaveLength(links);
    // Once before each new file it could refer to, and once at the end.
    expect(
      vi.mocked(engine.inspectReferences).mock.calls.length,
    ).toBeLessThanOrEqual(files.length + 2);
    // Each of those links is still recorded.
    expect(observations.filter((o) => toFile(o.requestedUrl))).toHaveLength(
      links,
    );
    queued.mockRestore();
  },
);

it('reads an address found again as something more once, as all it was found as', async () => {
  // Fails if someone keeps only the first way a waiting address was found (a
  // page both surfaces link is then recorded for one of them, and a sitemap
  // robots.txt names is not read among the site's own indexes), or reads it
  // again as what it was found as before.
  const linking: readonly [string, string] = [
    'text/html',
    '<!doctype html><title>Example</title><a href="/shared">Shared</a>',
  ];
  const crawler = new CrawlSession(
    [
      { id: 'website', kind: 'website', url: `${SITE}/` },
      { id: 'docs', kind: 'docs', url: `${SITE}/docs` },
    ],
    siteOf({
      '/robots.txt': [
        'text/plain',
        `User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`,
      ],
      '/': linking,
      '/docs': linking,
      '/shared': ['text/html', '<!doctype html><title>Shared</title>'],
    })(20_000),
  );
  const readsOf = (path: string, kept: readonly Observation[]) =>
    kept.filter((o) => o.requestedUrl === SITE + path).map((o) => o.surfaceIds);

  const indexes = await crawler.collectEssentials();
  expect(readsOf('/sitemap.xml', indexes)).toEqual([['docs', 'website']]);
  const rest = await crawler.collectRemaining(() => undefined);
  expect(readsOf('/sitemap.xml', rest)).toEqual([]);
  expect(readsOf('/shared', rest)).toEqual([['docs', 'website']]);
});
