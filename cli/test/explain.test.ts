import { describe, expect, it } from 'vitest';

import { checkCatalog } from '@agentrail/agent-readiness';

import { explainCheck, runExplain } from '../src/commands/explain.js';
import { EXIT } from '../src/errors.js';

function io() {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: {
        write: (text: string) => {
          out += text;
        },
      },
      stderr: {
        write: (text: string) => {
          err += text;
        },
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

describe('agentrail explain', () => {
  // Fails if explain stops printing the catalog facts a developer looks a
  // check up for: name, layer, scored status, points, summary, fix guidance.
  it('explains a scored check in text', () => {
    const run = io();
    expect(runExplain(run.io, ['llms-txt-exists'])).toBe(EXIT.ok);
    expect(run.stdout()).toContain('llms-txt-exists —');
    expect(run.stdout()).toMatch(/Layer {4}\w+ \(weight \d+ of 100\)/u);
    expect(run.stdout()).toContain('Status   scored');
    expect(run.stdout()).toMatch(/Points {3}\d+/u);
    expect(run.stdout()).toContain('How to fix it:');
    expect(run.stdout()).toContain('Reference: https://llmstxt.org/');
  });

  it('marks emerging checks as never scored, in text and JSON', () => {
    const emerging = checkCatalog.find((entry) => entry.label !== null);
    expect(emerging).toBeDefined();
    if (emerging === undefined) return;
    const text = io();
    expect(runExplain(text.io, [emerging.id])).toBe(EXIT.ok);
    expect(text.stdout()).toContain(
      `Status   ${emerging.label} (run and shown, never scored)`,
    );

    const json = io();
    expect(runExplain(json.io, [emerging.id, '--format', 'json'])).toBe(
      EXIT.ok,
    );
    const parsed = JSON.parse(json.stdout()) as ReturnType<typeof explainCheck>;
    expect(parsed).toMatchObject({
      id: emerging.id,
      name: emerging.name,
      layer: emerging.layer,
      status: emerging.label,
      points: emerging.points,
      summary: emerging.whatWeChecked,
    });
    expect(parsed.fix.length).toBeGreaterThan(0);
    expect(parsed.fix[0]?.steps.length).toBeGreaterThan(0);
  });

  // Fails if an unknown id exits 0/1 (read in CI as a scan result) or stops
  // suggesting the catalog ids it might have meant.
  it('exits 2 with suggestions for an unknown check id', () => {
    const run = io();
    expect(runExplain(run.io, ['llms-txt'])).toBe(EXIT.usage);
    expect(run.stderr()).toContain('No check "llms-txt" in the catalog.');
    expect(run.stderr()).toContain('llms-txt-exists');
    expect(run.stdout()).toBe('');
  });

  it.each([
    [[]],
    [['a', 'b']],
    [['llms-txt-exists', '--format', 'xml']],
    [['--nope']],
  ])('exits 2 for %j', (argv) => {
    const run = io();
    expect(runExplain(run.io, argv)).toBe(EXIT.usage);
    expect(run.stderr()).toMatch(/agentrail explain --help/u);
  });

  it('prints help', () => {
    const run = io();
    expect(runExplain(run.io, ['--help'])).toBe(EXIT.ok);
    expect(run.stdout()).toContain('Usage: agentrail explain <check-id>');
  });
});
