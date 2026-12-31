import type { AgentReadinessFinding, Observation } from '@agentrail/contracts';
import { expect, it } from 'vitest';

import { remediationInput } from '../../src/modules/agent-readiness/fix-prompt.js';

const SCAN_ID = '00000000-0000-4000-8000-000000000001';
const PAGE = 'https://example.com/';

/** A complete, successful read whose body the collector keeps nowhere. */
const bodiless = (
  id: string,
  read: Pick<Observation, 'kind' | 'payload'>,
): Observation =>
  ({
    id,
    attemptId: SCAN_ID,
    resourceId: id,
    surfaceIds: ['website'],
    requestedUrl: PAGE,
    finalUrl: PAGE,
    capturedAt: '2026-01-01T00:00:00.000Z',
    request: { method: 'GET', headers: [], bodySha256: null },
    response: { status: 200, headers: [], text: null },
    state: 'complete',
    reasonCode: null,
    ...read,
  }) as Observation;

/** The fix prompt's input for one finding that rests on `evidence`. */
function inputFor(evidence: readonly Observation[]) {
  const evidenceIds = evidence.map((o) => o.id);
  const finding: AgentReadinessFinding = {
    checkId: 'example-check',
    checkVersion: '1',
    resourceId: 'home',
    surfaceIds: ['website'],
    outcome: 'fail',
    reasonCode: 'example.reason',
    evidenceIds,
    assertions: [
      {
        id: 'part',
        outcome: 'fail',
        reasonCode: 'example.reason',
        evidenceIds,
      },
    ],
  };
  return remediationInput({
    scanId: SCAN_ID,
    targets: [{ id: 'website', kind: 'website', url: PAGE }],
    findings: [{ findingId: `${SCAN_ID}:0`, finding, resourceUrl: PAGE }],
    observations: new Map(evidence.map((o) => [o.id, o])),
  });
}

it('writes a fix prompt for a finding that rests on a page seen in Chrome and an MCP handshake, which keep no body', () => {
  // Fails if someone reads every piece of evidence as a metadata document:
  // asking the engine for a body the collector never keeps throws, and the
  // fix prompt of any such finding answers 500.
  const evidence = [
    bodiless('browser-view', { kind: 'browser', payload: null }),
    bodiless('mcp-handshake', {
      kind: 'protocol',
      payload: {
        metadata: {
          operation: 'mcp.runtime',
          sourceObservationId: 'home',
          contextUrl: PAGE,
          expectedIdentifier: null,
          advertised: true,
        },
      },
    }),
  ];

  expect(inputFor(evidence).findings[0]?.evidence).toEqual(
    evidence.map((o) => ({
      evidenceId: o.id,
      state: 'available',
      sourceUrl: PAGE,
      capturedAt: o.capturedAt,
      facts: [],
      snippet: null,
      truncated: false,
    })),
  );
});

it.each([
  ['a page', { kind: 'http', payload: null }],
  [
    'an auth.md',
    {
      kind: 'protocol',
      payload: {
        metadata: {
          operation: 'auth.instructions',
          sourceObservationId: 'home',
          contextUrl: PAGE,
          expectedIdentifier: null,
          advertised: true,
        },
      },
    },
  ],
] as const)('refuses %s read in full whose body is lost', (_, read) => {
  // Fails if someone answers for any evidence without a body: a lost one then
  // reads as a file with nothing in it, and nobody is told.
  expect(() => inputFor([bodiless('home', read)])).toThrow(
    'Reading a response body failed: the evidence holds none',
  );
});
