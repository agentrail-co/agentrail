import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { catalogBlock, withBlock } from './check-catalog-docs.mts';
import { specVersionsPage } from './check-spec-docs.mts';
import { camelCase, scaffold, testSource } from './scaffold-check.mts';
import { verifyNotice } from './verify-notice.mts';

const notice = readFileSync(new URL('../NOTICE', import.meta.url), 'utf8');

describe('verify:notice', () => {
  it('passes on the repository as committed', () => {
    expect(verifyNotice().problems).toEqual([]);
  });

  // Fails if someone weakens the check so a dropped attribution passes.
  it('fails when a family loses its NOTICE block', () => {
    const { problems } = verifyNotice(
      notice.replace('lock.json family: webmcp ', 'lock.json family: gone '),
    );
    expect(problems).toContainEqual(
      expect.stringMatching(/NOTICE has no block for family webmcp/u),
    );
  });
});

describe('check:catalog-docs', () => {
  it('finds README.md in step with the catalog', () => {
    const readme = readFileSync(
      new URL('../README.md', import.meta.url),
      'utf8',
    );
    expect(withBlock(readme, catalogBlock())).toBe(readme);
  });
});

describe('check:spec-docs', () => {
  const docs = new URL('../docs/', import.meta.url);
  const specifications = new URL(
    '../packages/agent-readiness/src/specifications/',
    import.meta.url,
  );
  const json = (path: string): unknown =>
    JSON.parse(readFileSync(new URL(path, specifications), 'utf8'));
  const rows = specVersionsPage()
    .split('\n')
    .filter((line) => line.startsWith('| ') && line.includes('https://'));

  it('finds docs/specification-versions.md in step with the pinned entries', () => {
    expect(
      readFileSync(new URL('specification-versions.md', docs), 'utf8'),
    ).toBe(specVersionsPage());
  });

  // Fails if someone drops a source file, or skips the entries that have no
  // validator (a reference copy, a license text).
  it('has one row for every lock.json and sources.json entry', () => {
    const lock = json('lock.json') as { sourceUrl: string }[];
    const { sources } = json('api-auth/sources.json') as {
      sources: { url: string }[];
    };
    const pinned = [
      ...lock.map((entry) => entry.sourceUrl),
      ...sources.map((source) => source.url),
    ];
    const listed = rows.map((row) => /<(https:[^>]+)>/u.exec(row)?.[1]);
    expect(listed.toSorted()).toEqual(pinned.toSorted());
  });

  // Fails if a path is resolved from the wrong directory: lock.json's are
  // relative to specifications/, sources.json's to specifications/api-auth/.
  it('links every row to a file in the repository', () => {
    for (const row of rows) {
      const link = /\]\(([^)]+)\)/u.exec(row)?.[1];
      expect(link, row).toBeDefined();
      expect(existsSync(new URL(link ?? '', docs)), row).toBe(true);
    }
  });

  // Fails if the page points at the pristine upstream copy, or calls a file
  // nothing validates with a validator.
  it('tells the validator from a reference copy', () => {
    const row = (text: string) => rows.find((line) => line.includes(text));
    expect(row('oas/3.0/schema')).toContain('/api-auth/openapi-3.0.json)');
    expect(row('/a2a.proto)')).toContain('reference only');
    expect(row('/a2a-card.json)')).not.toContain('reference only');
    expect(row('/LICENSE-OpenAPI.txt)')).toContain('reference only');
  });

  it('refuses a family NOTICE does not name', () => {
    expect(() =>
      specVersionsPage(
        notice.replace('lock.json family: webmcp ', 'lock.json family: gone '),
      ),
    ).toThrow(/NOTICE has no block for lock\.json family: webmcp/u);
  });
});

describe('scaffold:check', () => {
  it('names the export after the id', () => {
    expect(camelCase('llms-txt-exists')).toBe('llmsTxtExists');
  });

  it('writes the five synthetic cases', () => {
    const source = testSource('foundations', 'example-check');
    for (const name of [
      'valid',
      'invalid',
      'missing',
      'blocked',
      'unsupported',
    ])
      expect(source).toContain(`'${name}:`);
  });

  // Fails if the scaffold could overwrite or shadow a catalog check.
  it('refuses an id the catalog has, and a family that does not exist', () => {
    expect(() => scaffold('foundations', 'sitemap', { dryRun: true })).toThrow(
      /already has a check named sitemap/u,
    );
    expect(() => scaffold('nope', 'new-check', { dryRun: true })).toThrow(
      /No check family "nope"/u,
    );
  });
});

describe('action/action.yml', () => {
  function extractCheckScript(): string {
    const actionYaml = readFileSync(
      new URL('../action/action.yml', import.meta.url),
      'utf8',
    );
    const match =
      /id: check[\s\S]*?run: \|\n([\s\S]*?)\n\s*- if: always\(\) && steps\.check\.outputs\.dir/u.exec(
        actionYaml,
      );
    if (!match?.[1]) throw new Error('Could not find check step in action.yml');
    return match[1].replace(/^ {8}/gmu, '');
  }

  function runCheckStep(env: Record<string, string>, stubBody: string) {
    const dir = mkdtempSync(join(tmpdir(), 'action-test-'));
    try {
      const binDir = join(dir, 'bin');
      execFileSync('mkdir', ['-p', binDir]);
      const npxStub = join(binDir, 'npx');
      writeFileSync(npxStub, `#!/usr/bin/env bash\n${stubBody}\n`, 'utf8');
      chmodSync(npxStub, 0o755);
      const ghOutput = join(dir, 'github-output');
      const ghSummary = join(dir, 'github-summary');
      const argsLog = join(dir, 'args.log');
      writeFileSync(ghOutput, '', 'utf8');
      writeFileSync(ghSummary, '', 'utf8');
      execFileSync('bash', ['-c', extractCheckScript()], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          RUNNER_TEMP: dir,
          GITHUB_OUTPUT: ghOutput,
          GITHUB_STEP_SUMMARY: ghSummary,
          ARGS_LOG: argsLog,
          FAIL_BELOW: '70',
          DOCS: '',
          API: '',
          EMULATE_AGENTS: 'false',
          CLI_VERSION: '0.3.0',
          ...env,
        },
        encoding: 'utf8',
      });
      const outputs = Object.fromEntries(
        readFileSync(ghOutput, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const idx = line.indexOf('=');
            return [line.slice(0, idx), line.slice(idx + 1)];
          }),
      );
      const recordedArgs = readFileSync(argsLog, 'utf8').trim().split('\n');
      return { outputs, recordedArgs };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Fails if someone drops `--` before "$URL", lets exit 0 pass without
  // result.json, or emits a non-empty `json` output when no JSON file exists.
  it('terminates options before URL and fails with empty json when result.json is absent', () => {
    const helpLike = runCheckStep(
      { URL: '--help' },
      'printf "%s\\n" "$@" > "$ARGS_LOG"\necho "Usage help"\nexit 0',
    );
    expect(helpLike.recordedArgs.slice(-2)).toEqual(['--', '--help']);
    expect(helpLike.outputs['exit-code']).toBe('5');
    expect(helpLike.outputs.json).toBe('');

    const usageExit = runCheckStep(
      { URL: 'not-a-url' },
      'printf "%s\\n" "$@" > "$ARGS_LOG"\nexit 2',
    );
    expect(usageExit.outputs['exit-code']).toBe('2');
    expect(usageExit.outputs.json).toBe('');
  });
});
