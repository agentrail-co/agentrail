import { describe, expect, it } from 'vitest';

import { outputMode, render } from '../src/output.js';
import { testRuntime } from './support/test-runtime.js';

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

describe('terminal list rendering', () => {
  // Fails if primitive or mixed arrays are mistaken for record rows,
  // losing values, splitting strings into columns or throwing on null.
  it.each([
    { items: [null] },
    { items: ['alpha', 'beta'] },
    { items: [1, 2, false, true] },
    { items: [[1, 2], [3]] },
    { items: [{ id: 'run-1' }, null, 42] },
  ])('preserves non-record items: $items', ({ items }) => {
    expect(render(items)).toBe(`${JSON.stringify(items, null, 2)}\n`);
  });

  it('retains the pagination cursor for a mixed list', () => {
    const items = [null, { id: 'run-1' }];
    expect(render({ items, nextCursor: 'next-page' })).toBe(
      `${JSON.stringify(items, null, 2)}\nMore: --cursor next-page\n`,
    );
  });

  // Fails if the fallback replaces conventional record tables.
  it('keeps record tables and their pagination unchanged', () => {
    const items = [{ id: 'a', score: 80 }, { id: 'b', score: 90 }];
    const table = 'id  score\na   80\nb   90\n';
    expect(render(items)).toBe(table);
    expect(render({ items, nextCursor: 'next-page' })).toBe(
      `${table}More: --cursor next-page\n`,
    );
  });

  it('keeps the empty list message', () => {
    expect(render([])).toBe('0 items\n');
    expect(render({ items: [] })).toBe('0 items\n');
  });
});
