import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';

import { createParallelSearch } from '../../../src/adapters/readiness-lookups/parallel-search.js';
import { LookupProviderError } from '../../../src/ports/readiness-lookups.js';

/**
 * Parallel Search refusing the key, replaying its captured answer
 * (`fixtures/readiness-lookups/parallel-search-invalid-key.json`, captured
 * 2026-10-19 with a deliberately invalid key) from a local server.
 *
 * Fails if someone drops Parallel's code and sentence from the failure, so
 * the report says only "answered HTTP 401".
 */
it("keeps Parallel's code and sentence when it refuses the key", async () => {
  const body = readFileSync(
    new URL(
      '../../fixtures/readiness-lookups/parallel-search-invalid-key.json',
      import.meta.url,
    ),
    'utf8',
  );
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const failure = await createParallelSearch({
      apiKey: 'test-key',
      requestTimeoutMs: 5_000,
      baseUrl: `http://127.0.0.1:${String(port)}/`,
    })
      ['brand-search']({
        domain: 'mailer.test',
        brand: 'mailer',
        productTerm: null,
      })
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
    expect(failure).toBeInstanceOf(LookupProviderError);
    expect(failure).toMatchObject({
      retriable: false,
      status: 401,
      failure: 'Parallel answered 401 16: Invalid API key (C.1)',
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** Parallel replayed from a local server: every request answered `status` with `body`. */
async function parallelAnswering(
  status: number,
  body: unknown,
  run: (search: ReturnType<typeof createParallelSearch>) => Promise<void>,
) {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(
      createParallelSearch({
        apiKey: 'test-key',
        requestTimeoutMs: 5_000,
        baseUrl: `http://127.0.0.1:${String(port)}/`,
      }),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/**
 * Parallel refusing for credit, in the error shape its errors reference
 * documents (synthetic: no such answer was captured).
 *
 * Fails if someone reads only the captured `{ code, message }` shape again,
 * so an account out of credit is reported as "answered HTTP 402" with
 * Parallel's sentence and reference lost.
 */
it("keeps Parallel's sentence and reference from its documented error shape", async () => {
  await parallelAnswering(
    402,
    {
      type: 'error',
      error: {
        ref_id: 'ref-example-1',
        message: 'Insufficient credit in account',
        detail: { query: 'mailer' },
      },
    },
    async (search) => {
      const failure = await search['brand-search']({
        domain: 'mailer.test',
        brand: 'mailer',
        productTerm: null,
      }).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(failure).toBeInstanceOf(LookupProviderError);
      expect(failure).toMatchObject({
        retriable: false,
        status: 402,
        failure:
          'Parallel answered 402 Insufficient credit in account (ref ref-example-1)',
      });
    },
  );
});

/**
 * A result Parallel answers without a title (its reference: `string | null`,
 * "if available"; synthetic).
 *
 * Fails if someone requires a title again, so one untitled result fails the
 * whole search with "did not have the expected shape".
 */
it('reads a result without a title', async () => {
  await parallelAnswering(
    200,
    {
      search_id: 'search-example-1',
      results: [
        { url: 'https://mailer.example.com/', title: null },
        { url: 'https://docs.mailer.example.com/' },
        { url: 'https://mailer.example.com/api', title: 'Mailer API' },
      ],
    },
    async (search) => {
      const answer = await search['brand-search']({
        domain: 'mailer.example.com',
        brand: 'mailer',
        productTerm: null,
      });
      expect(answer.results).toEqual([
        { url: 'https://mailer.example.com/', title: '' },
        { url: 'https://docs.mailer.example.com/', title: '' },
        { url: 'https://mailer.example.com/api', title: 'Mailer API' },
      ]);
    },
  );
});

/**
 * Parallel Search request contract against `/v1/search` with `mode: 'fast'`.
 *
 * Fails if someone reverts to `/v1beta/search`, drops `mode: 'fast'` (paying
 * 5x for default `advanced` excerpts we discard), re-adds the legacy
 * `parallel-beta` header, or puts `max_results` at the top level (which
 * `/v1/search` rejects with HTTP 422).
 */
it('calls /v1/search in fast mode with advanced_settings.max_results', async () => {
  let receivedMethod: string | undefined;
  let receivedUrl: string | undefined;
  let receivedBetaHeader: string | string[] | undefined;
  let receivedBody: unknown;
  const server = createServer((request, response) => {
    receivedMethod = request.method;
    receivedUrl = request.url;
    receivedBetaHeader = request.headers['parallel-beta'];
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          search_id: 'search-example-2',
          results: [{ url: 'https://mailer.example.com/', title: 'Mailer' }],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const answer = await createParallelSearch({
      apiKey: 'test-key',
      requestTimeoutMs: 5_000,
      baseUrl: `http://127.0.0.1:${String(port)}/`,
    })['brand-search']({
      domain: 'mailer.example.com',
      brand: 'mailer',
      productTerm: 'email API',
    });
    expect(answer).toEqual({
      asked: 'mailer email API',
      results: [{ url: 'https://mailer.example.com/', title: 'Mailer' }],
    });
    expect(receivedMethod).toBe('POST');
    expect(receivedUrl).toBe('/v1/search');
    expect(receivedBetaHeader).toBeUndefined();
    expect(receivedBody).toEqual({
      search_queries: ['mailer email API'],
      mode: 'fast',
      advanced_settings: { max_results: 10 },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
