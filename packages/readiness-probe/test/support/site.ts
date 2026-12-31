import type { AgentReadinessReadLimits } from '@agentrail/readiness-contracts';
import { createContext, type Network } from '../../src/types.js';
import { hostedUrlPolicy } from '../../src/url-policy.js';

export const SITE = 'https://example.com';

/**
 * A site answered from memory: a path's type and body, a redirect, or a 404. An
 * address on another host is given whole.
 */
export function siteOf(
  files: Readonly<Record<string, readonly [string, string]>>,
) {
  const network: Network = {
    fetch: (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const file = files[url.origin === SITE ? url.pathname : url.href];
      return Promise.resolve(
        file?.[0] === 'redirect'
          ? new Response(null, {
              status: 302,
              headers: { location: file[1] },
            })
          : file
            ? new Response(file[1], { headers: { 'content-type': file[0] } })
            : new Response('Not found', { status: 404 }),
      );
    },
    lookup: () => Promise.resolve([]),
    dnsServer: { address: '127.0.0.1', port: 9 },
  };
  return (budgetMs: number, limits?: AgentReadinessReadLimits) =>
    createContext({
      scanId: '00000000-0000-4000-8000-000000000001',
      referenceTime: '2026-01-01T00:00:00.000Z',
      deadlineAt: Date.now() + budgetMs,
      pageConcurrency: 4,
      network,
      urlPolicy: hostedUrlPolicy,
      limits,
      record: () => undefined,
      stage: () => undefined,
    });
}
