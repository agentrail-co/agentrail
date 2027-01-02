import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BaselineError,
  parseBaseline,
  readBaseline,
} from '../src/check/baseline.js';

const report = {
  tool: { name: 'agentrail-cli' },
  url: 'https://example.com/測試/🚀',
  score: 60,
  profile: {
    kind: 'local',
    browser: false,
    emulateAgents: false,
    method: 3,
  },
  checks: [{ id: 'json-ld', status: 'passed', counted: true }],
};
const json = JSON.stringify(report);
const malformedUtf8 = Buffer.from(json.replace('測試', '!'), 'utf8');
// Replace the ASCII marker inside the URL, not any JSON syntax.
malformedUtf8[malformedUtf8.indexOf(0x21)] = 0xff;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agentrail-baseline-encoding-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('baseline file encoding', () => {
  // Fails if the reader assumes UTF-8 without stripping its BOM or
  // rejects a valid UTF-16 report redirected by Windows PowerShell.
  it.each([
    { name: 'utf8', bytes: Buffer.from(json, 'utf8') },
    { name: 'utf8-bom', bytes: Buffer.from('\ufeff' + json, 'utf8') },
    { name: 'utf16le-bom', bytes: Buffer.from('\ufeff' + json, 'utf16le') },
    {
      name: 'utf16be-bom',
      bytes: Buffer.from('\ufeff' + json, 'utf16le').swap16(),
    },
  ])('reads $name without losing Unicode', async ({ name, bytes }) => {
    const file = join(dir, `${name}.json`);
    await writeFile(file, bytes);
    expect(await readBaseline(file)).toEqual(parseBaseline(report));
  });

  // Fails if the decoder silently replaces invalid bytes and allows a
  // corrupted baseline to be used for regression detection.
  it.each([
    { name: 'malformed-utf8', bytes: malformedUtf8 },
    {
      name: 'truncated-utf16',
      bytes: Buffer.concat([
        Buffer.from('\ufeff' + json, 'utf16le'),
        Buffer.from([0x00]),
      ]),
    },
  ])('rejects $name', async ({ name, bytes }) => {
    const file = join(dir, `${name}.json`);
    await writeFile(file, bytes);
    await expect(readBaseline(file)).rejects.toThrow(BaselineError);
    await expect(readBaseline(file)).rejects.toThrow(
      'not valid UTF-8 or BOM-marked UTF-16 JSON',
    );
  });

  it('still rejects non-JSON content with a BOM', async () => {
    const file = join(dir, 'not-json.json');
    await writeFile(file, '\ufeff# Not a report', 'utf16le');
    await expect(readBaseline(file)).rejects.toThrow('it is not JSON');
  });
});
