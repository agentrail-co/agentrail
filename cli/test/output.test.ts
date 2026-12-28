import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { say, tell, outputMode } from '../src/output.js';
import { run } from '../src/program.js';
import type { Credential } from '../src/credentials.js';
import {
  startFakeAgentrail,
  type FakeAgentrail,
} from './support/fake-agentrail.js';
import { memoryKeychain, testRuntime } from './support/test-runtime.js';

describe('output mode', () => {
  // An agent or a pipe gets JSON; only a person at a terminal gets a
  // table. Fails too if someone goes back to a list of the CLI's own: Gemini
  // CLI and Codex give their commands a terminal, and would get a table.
  it.each([
    ['a terminal', 'table', true, {}, false],
    ['a pipe', 'json', false, {}, false],
    ['a terminal with --json', 'json', true, {}, true],
    ['a terminal inside Claude Code', 'json', true, { CLAUDECODE: '1' }, false],
    ['a terminal inside Cursor', 'json', true, { CURSOR_AGENT: '1' }, false],
    ['a terminal an agent names', 'json', true, { AGENT: 'codex' }, false],
    ['a terminal inside Gemini CLI', 'json', true, { GEMINI_CLI: '1' }, false],
    [
      'a terminal inside Codex',
      'json',
      true,
      { CODEX_SANDBOX: 'seatbelt' },
      false,
    ],
    ['a terminal set to CI=1 by hand', 'table', true, { CI: '1' }, false],
  ])('prints to %s as %s', async (_case, expected, terminal, env, json) => {
    const { runtime } = await testRuntime({
      mcpUrl: 'http://127.0.0.1:1/mcp',
      terminal,
      env,
    });
    expect(outputMode(runtime, json)).toBe(expected);
  });
});

describe('quiet and color', () => {
  let agentrail: FakeAgentrail;
  beforeEach(async () => {
    agentrail = await startFakeAgentrail();
  });
  afterEach(async () => {
    await agentrail.close();
  });

  async function signedIn(
    options: {
      terminal?: boolean;
      env?: Record<string, string>;
    } = {},
  ) {
    agentrail.accessTokens.add('access-signed-in');
    const keychain = memoryKeychain();
    const credential: Credential = {
      environment: 'dev',
      accessToken: 'access-signed-in',
      refreshToken: undefined,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      tokenEndpoint: agentrail.tokenEndpoint,
      clientId: 'client_test',
      resource: agentrail.mcpUrl,
      email: undefined,
    };
    keychain.set('dev', JSON.stringify(credential));
    return testRuntime({ mcpUrl: agentrail.mcpUrl, keychain, ...options });
  }

  // Fails if --quiet swallows an error, or if status still prints with --quiet.
  it('drops status lines with --quiet and keeps stdout and errors', async () => {
    const quiet = await signedIn();
    expect(
      await run(quiet.runtime, [
        '--env',
        'dev',
        '--quiet',
        'competitors',
        'list',
      ]),
    ).toBe(0);
    expect(JSON.parse(quiet.stdout())).toEqual({
      items: [{ id: 'c-1', name: 'Rival', aliases: [] }],
      nextCursor: null,
    });
    expect(quiet.stderr()).toBe('');

    const loud = await signedIn();
    expect(
      await run(loud.runtime, ['--env', 'dev', 'competitors', 'list']),
    ).toBe(0);
    expect(loud.stderr()).toContain('1 competitor.');

    const failed = await signedIn();
    expect(
      await run(failed.runtime, [
        '--env',
        'dev',
        '--quiet',
        'competitors',
        'create',
      ]),
    ).toBe(2);
    expect(failed.stderr()).toContain('Missing --name.');
  });

  // Fails if a signed-in command on a terminal emits ANSI when NO_COLOR or
  // --no-color is set. Help and tables are otherwise plain; `check` is the
  // command that colors its report.
  it('emits no ANSI from a terminal command when NO_COLOR or --no-color is set', async () => {
    const env = await signedIn({ terminal: true, env: { NO_COLOR: '1' } });
    expect(await run(env.runtime, ['--env', 'dev', '--help'])).toBe(0);
    expect(env.stdout()).not.toMatch(/\u001b\[/u);
    expect(env.stderr()).not.toMatch(/\u001b\[/u);
    expect(
      await run(env.runtime, ['--env', 'dev', 'competitors', 'list']),
    ).toBe(0);
    expect(env.stdout()).not.toMatch(/\u001b\[/u);
    expect(env.stderr()).not.toMatch(/\u001b\[/u);

    const flag = await signedIn({ terminal: true });
    expect(
      await run(flag.runtime, [
        '--env',
        'dev',
        '--no-color',
        'competitors',
        'list',
      ]),
    ).toBe(0);
    expect(flag.stdout()).not.toMatch(/\u001b\[/u);
    expect(flag.stderr()).not.toMatch(/\u001b\[/u);
  });

  it('lets --quiet hide say() and still prints tell()', async () => {
    const cli = await testRuntime({ mcpUrl: 'http://127.0.0.1:1/mcp' });
    const quiet = { ...cli.runtime, quiet: true };
    say(quiet, '1 competitor.');
    tell(quiet, 'Missing --name.');
    expect(cli.stderr()).toBe('Missing --name.\n');
  });
});
