import { describe, expect, it } from 'vitest';

import { checkCatalog, templatesFor } from '@agentrail/agent-readiness';

import { runExplain } from '../src/commands/explain.js';

function explain(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const code = runExplain(
    {
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
    },
    argv,
  );
  return { code, stdout, stderr };
}

describe('agentrail explain', () => {
  // Fails if someone drops a fact issue #12 asks for from the text output.
  it('prints a scored check with its points and fix guidance', () => {
    const { code, stdout, stderr } = explain('ard-catalog');
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(stdout).toContain('ARD discovery (ard-catalog)');
    expect(stdout).toContain('Layer   discovery (weight 20 of 100)');
    expect(stdout).toMatch(/^Status {2}scored$/mu);
    expect(stdout).toMatch(/^Points {2}1$/mu);
    expect(stdout).toContain('/.well-known/ard.json');
    expect(stdout).toContain('How to fix');
    expect(stdout).toMatch(/^Reference {2}https:\/\//mu);
    expect(stdout).toMatch(/^Verify \(first set .*\)\ncurl /mu);
  });

  // Fails if an emerging check's points read as if they count.
  it('says an emerging check is never scored', () => {
    const { stdout } = explain('ai-catalog-published');
    expect(stdout).toContain('Status  emerging (run and shown, never scored)');
    expect(stdout).toContain('Points  1 (bonus)');
  });

  // Fails if a check is added that explain cannot describe, or a JSON key a
  // script reads is renamed.
  it('explains every check in the catalog as JSON', () => {
    for (const entry of checkCatalog) {
      const { code, stdout } = explain(entry.id, '--format', 'json');
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        id: entry.id,
        name: entry.name,
        layer: entry.layer,
        status: entry.label ?? 'scored',
        points: entry.points,
        bonus: entry.bonus,
        summary: entry.whatWeChecked,
        fixes: templatesFor(entry.id).map(({ steps }) => ({ steps })),
      });
    }
  });

  // Fails if a check the engine has no fix template for is printed as if its
  // guidance were complete.
  it('says so when a check has no fix steps', () => {
    const entry = checkCatalog.find(({ id }) => templatesFor(id).length === 0);
    if (entry === undefined) return;
    expect(explain(entry.id).stdout).toContain(
      'No fix steps are written for this check yet.',
    );
  });

  // Fails if a mistyped id exits 0 or 1, or no longer names the likely one.
  it('exits 2 and names similar ids for an unknown id', () => {
    const { code, stdout, stderr } = explain('ard-catalogue');
    expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
    expect(stderr).toContain('No check has the id "ard-catalogue".');
    expect(stderr).toContain('ard-catalog');
    expect(explain('zzz').stderr).not.toContain('Similar');
  });

  // Fails if the closest spelling is cut from a crowded family of ids, or a
  // typo in an id of one word finds nothing.
  it.each([
    ['mcp-sever', 'mcp-server'],
    ['sitempa', 'sitemap'],
  ])('suggests the closest spelling first for %s', (typo, meant) => {
    expect(explain(typo).stderr).toMatch(
      new RegExp(`Similar ids: ${meant}[,.]`, 'u'),
    );
  });

  it.each([
    ['no id', []],
    ['two ids', ['ard-catalog', 'ard-entries-valid']],
    ['an unknown format', ['ard-catalog', '--format', 'xml']],
    ['an unknown flag', ['ard-catalog', '--nope']],
  ])('exits 2 for %s', (_, argv) => {
    const { code, stdout, stderr } = explain(...argv);
    expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
    expect(stderr).toContain('agentrail explain --help');
  });

  it('prints its help', () => {
    expect(explain('--help')).toMatchObject({ code: 0, stderr: '' });
  });
});
