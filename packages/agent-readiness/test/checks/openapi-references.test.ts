import type { Observation } from '@agentrail/readiness-contracts';
import { expect, it, vi } from 'vitest';
import { inspectReferences } from '../../src/checks/api-auth/openapi.js';

const SITE = 'https://example.com';

/** A file read whole, whose body says when it is read again. */
function file(path: string, text: string) {
  const bodyRead = vi.fn(() => text);
  const observation: Observation = {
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
      headers: [{ name: 'content-type', value: 'application/yaml' }],
      get text() {
        return bodyRead();
      },
    },
    state: 'complete',
    reasonCode: null,
    payload: null,
  };
  return { observation, bodyRead };
}

it('parses a file a description refers to many times once when it is not a document', () => {
  // Fails if someone parses such a file again at every reference to it: a
  // site that serves one page for every address then holds the scan past its
  // deadline.
  const shared = file('/shared.yaml', 'a: [unclosed');
  const once = (references: number) => {
    shared.bodyRead.mockClear();
    const description = {
      openapi: '3.1.0',
      info: { title: 'Example', version: '1' },
      paths: {},
      components: {
        schemas: Object.fromEntries(
          Array.from({ length: references }, (_, n) => [
            `S${String(n)}`,
            { $ref: `${SITE}/shared.yaml#/S${String(n)}` },
          ]),
        ),
      },
    };
    const { reason } = inspectReferences(
      description,
      file('/openapi.json', '').observation,
      { observations: [shared.observation] },
    );
    return { reason, reads: shared.bodyRead.mock.calls.length };
  };
  const single = once(1);
  expect(single.reason).toBe('metadata.invalid_document');
  expect(once(200)).toEqual(single);
});
