import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { describe, expect, it } from 'vitest';

import { markedIn, markSecrets, mintSimulationRunToken } from '../src/index.js';

/**
 * The record the runner stores is piped through the marker, so a secret the
 * agent wrote into a file or its output never reaches storage, and a tar's
 * offsets stay where its headers say. The bytes are captured records (see
 * fixtures/README.md); where a secret sits in them is synthetic: a run token
 * written over the file's bytes at a chosen offset.
 */

const fixture = (name: string): Buffer =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

const runToken = mintSimulationRunToken({
  secret: 'a-shared-secret-between-the-control-plane-and-the-gateway',
  executionId: '0193f8c2-1111-7000-8000-000000000001',
  provider: 'anthropic',
  expiresAt: new Date('2026-09-22T10:30:00.000Z'),
});
const testKey = 'sk_test_51HxLedgerlinePayouts00';

function withSecretAt(bytes: Buffer, offset: number, secret: string): Buffer {
  const copy = Buffer.from(bytes);
  Buffer.from(secret).copy(copy, offset);
  return copy;
}

async function mark(
  input: Buffer,
  splitAt: readonly number[],
  values: readonly string[],
): Promise<Buffer> {
  const bounds = [0, ...splitAt, input.length];
  const chunks = bounds
    .slice(1)
    .map((end, i) => input.subarray(bounds[i], end));
  return buffer(Readable.from(chunks).pipe(markSecrets(values)));
}

describe('markSecrets', () => {
  // The greet.test.ts body starts at byte 1536 of the captured workspace.tar.
  const tarWithToken = withSecretAt(fixture('workspace.tar'), 1600, runToken);
  const streamWithKey = withSecretAt(
    fixture('claude-code-stream.jsonl'),
    400,
    testKey,
  );

  it.each([
    {
      name: 'a run token split across two chunks of workspace.tar',
      input: tarWithToken,
      splitAt: [1600 + 20],
      secret: runToken,
      offset: 1600,
    },
    {
      name: 'a test key split three ways in the stream',
      input: streamWithKey,
      splitAt: [405, 410],
      secret: testKey,
      offset: 400,
    },
  ])(
    'replaces $name with a marker of the same length, nothing else',
    async ({ input, splitAt, secret, offset }) => {
      const output = await mark(input, splitAt, [secret]);

      expect(output.length).toBe(input.length);
      expect(output.includes(Buffer.from(secret))).toBe(false);
      const marker = output.subarray(offset, offset + secret.length).toString();
      expect(marker).toMatch(/^\[argus-secret-*\]$/);
      expect(marker.length).toBe(Buffer.byteLength(secret));
      expect(output.subarray(0, offset)).toEqual(input.subarray(0, offset));
      expect(output.subarray(offset + secret.length)).toEqual(
        input.subarray(offset + secret.length),
      );
    },
  );

  // Synthetic: a login password holding a quote, a backslash, an `&` and a
  // space, as each writer escapes it.
  const password = 'pa"ss\\word&1 x';
  it.each([
    { name: 'JSON string', written: 'pa\\"ss\\\\word&1 x' },
    // A product's JSON response, stored as a JSON string (network.jsonl's body).
    {
      name: 'JSON string inside a JSON string',
      written: 'pa\\\\\\"ss\\\\\\\\word&1 x',
    },
    { name: 'URL', written: 'pa%22ss%5Cword%261%20x' },
    { name: 'form body', written: 'pa%22ss%5Cword%261+x' },
  ])('replaces a value written in its $name form', async ({ written }) => {
    const input = withSecretAt(
      fixture('claude-code-stream.jsonl'),
      400,
      written,
    );

    const output = await mark(input, [405], [password]);

    expect(output.includes(Buffer.from(written))).toBe(false);
    expect(output.length).toBe(input.length);
  });

  it('leaves a prefix of a value alone when the value is not there', async () => {
    const prefixOnly = withSecretAt(
      fixture('claude-code-stream.jsonl'),
      400,
      testKey.slice(0, -4),
    );

    const output = await mark(prefixOnly, [410], [testKey]);

    expect(output).toEqual(prefixOnly);
  });

  it('replaces a value that starts with another whole, though the shorter one ends a chunk', async () => {
    // Synthetic: two values where one is the other's start, split so the
    // shorter one is complete at the end of the first chunk.
    const input = Buffer.from('XXABCXYZYY');

    const output = await mark(input, [5], ['ABC', 'ABCXYZ']);

    expect(output.toString()).toBe('XX######YY');
  });

  it('marks a value shorter than the bracketed marker with #', async () => {
    const input = withSecretAt(
      fixture('claude-code-stream.jsonl'),
      400,
      'hunter2',
    );

    const output = await mark(input, [403], ['hunter2']);

    expect(output.subarray(400, 407).toString()).toBe('#######');
    expect(output.length).toBe(input.length);
  });

  // A server that escapes "/" in JSON (PHP's json_encode, Symfony's
  // JsonResponse) returns a base64 key holding one as `ab\/cd`; stored as a
  // network line's `body`, it reads `ab\\/cd`. Fails if someone matches
  // only the forms JSON.stringify writes: the key would be stored readable.
  it('replaces a key a server returned with its slashes escaped', async () => {
    // AWS's documented example secret key: real-shaped base64, not a secret.
    const key = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    const phpBody = `{"secret":"${key.replaceAll('/', '\\/')}"}`;
    const line = Buffer.from(
      `${JSON.stringify({
        seq: 3,
        phase: 'agent',
        event: { type: 'exchange', response: { status: 200, body: phpBody } },
      })}\n${phpBody}\n`,
    );

    const output = await mark(line, [40], [key]);

    expect(output.toString()).not.toContain('EXAMPLEKEY');
    expect(output.length).toBe(line.length);
  });

  // Fails if `markSecrets` holds back `longest secret - 1` bytes on every
  // chunk: short lines written seconds apart sit buffered until later chunks
  // or stream end, delaying the newline that triggers timestamping.
  it('emits each complete line immediately even with a 200-byte secret configured', () => {
    const longSecret = `sk_test_${'a'.repeat(192)}`;
    const stream = markSecrets([longSecret]);
    const emitted: string[] = [];
    stream.on('data', (chunk: Buffer) => {
      emitted.push(chunk.toString('utf8'));
    });

    stream.write('line-one\n');
    expect(emitted.join('')).toBe('line-one\n');

    stream.write(`has=${longSecret}\n`);
    expect(emitted.join('')).toBe(
      `line-one\nhas=[argus-secret${'-'.repeat(longSecret.length - 14)}]\n`,
    );

    stream.write('line-three\n');
    expect(emitted.join('')).toBe(
      `line-one\nhas=[argus-secret${'-'.repeat(longSecret.length - 14)}]
line-three\n`,
    );
    stream.end();
  });

  // Fails if `markSecrets` holds back more than a possible secret prefix, or
  // fails to release it once the next chunk rules out the secret.
  it('holds back only bytes that could start a secret', () => {
    const longSecret = `sk_test_${'b'.repeat(192)}`;
    const stream = markSecrets([longSecret]);
    const emitted: string[] = [];
    stream.on('data', (chunk: Buffer) => {
      emitted.push(chunk.toString('utf8'));
    });

    stream.write('prefix=sk_te');
    expect(emitted.join('')).toBe('prefix=');

    stream.write('xt\n');
    expect(emitted.join('')).toBe('prefix=sk_text\n');
    stream.end();
  });

  // Fails if prefix-only holdback decides a match before a longer or
  // overlapping secret is ruled out, or double-masks bytes already replaced.
  it('matches markedIn byte-for-byte across all chunk splits for overlapping secrets', async () => {
    const cases = [
      { input: 'XXABCXYZYY', secrets: ['ABC', 'ABCXYZ'] },
      { input: 'XABCDEFG', secrets: ['ABCDE', 'CDEFG'] },
      { input: 'XABCG', secrets: ['ABCDE', '###F'] },
      { input: 'XABCDEF', secrets: ['ABCDE', '###F', 'CDEFG'] },
      {
        input: 'a_sk_test_123456_sk_test_999999\n',
        secrets: ['sk_test_123456', 'sk_test_999999'],
      },
    ];
    for (const { input, secrets } of cases) {
      const bytes = Buffer.from(input);
      const expected = markedIn(bytes, secrets);
      for (let i = 1; i < bytes.length; i += 1) {
        expect(await mark(bytes, [i], secrets)).toEqual(expected);
        for (let j = i + 1; j < bytes.length; j += 1) {
          expect(await mark(bytes, [i, j], secrets)).toEqual(expected);
        }
      }
    }
  });
});
