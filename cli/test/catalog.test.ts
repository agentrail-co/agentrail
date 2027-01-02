import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { valueOf } from '../src/catalog.js';
import type { CatalogTool, PropertySchema } from '../src/mcp.js';

/** One flag's value, by its schema in the platform's committed catalog. */
async function valueFrom(tool: string, property: string, text: string) {
  const tools = JSON.parse(
    await readFile(
      new URL('../../apps/api/agent-tools.json', import.meta.url),
      'utf8',
    ),
  ) as CatalogTool[];
  const schema = tools.find((one) => one.name === tool)?.inputSchema
    .properties?.[property];
  if (schema === undefined) throw new Error(`${tool} takes no ${property}`);
  return valueOf(text, schema, property);
}

describe('a flag whose schema is a union', () => {
  // Fails if someone counts a union's members rather than their types: a
  // choice between two strings then asks for JSON and refuses plain text.
  it.each([
    ['simulations_list_scenarios', 'surface', 'docs'],
    ['simulations_list_scenarios', 'surface', 'any'],
    ['simulations_list_runs', 'repository', 'none'],
    ['simulations_list_runs', 'repository', 'https://example.com/repo'],
  ])('takes plain text for %s %s: %s', async (tool, property, text) => {
    expect(await valueFrom(tool, property, text)).toBe(text);
  });

  // Fails if someone reads a union that also takes a list as text only: the
  // list would reach the server as one string.
  it('takes JSON for a string or a list of strings', async () => {
    const tool = 'simulations_list_analytics_reasons';
    expect(await valueFrom(tool, 'product', '["a","b"]')).toEqual(['a', 'b']);
    await expect(valueFrom(tool, 'product', 'a')).rejects.toThrow('takes JSON');
  });

  // Fails if someone reads a nested or nullable union by its members, or takes
  // text for a union that is not of strings.
  const text = { type: 'string' };
  it.each<[string, PropertySchema, string, unknown]>([
    ['nested strings', { anyOf: [text, { anyOf: [text, text] }] }, 'a', 'a'],
    [
      'strings or null, given null',
      { anyOf: [text, text, { type: 'null' }] },
      'null',
      null,
    ],
    [
      'strings or null, given text',
      { anyOf: [text, text, { type: 'null' }] },
      'a',
      'a',
    ],
    ['numbers', { anyOf: [{ type: 'number' }, { type: 'number' }] }, '5', 5],
    [
      'booleans',
      { anyOf: [{ type: 'boolean' }, { type: 'boolean' }] },
      'false',
      false,
    ],
    [
      'lists',
      { anyOf: [{ type: 'array' }, { type: 'array' }] },
      '["a"]',
      ['a'],
    ],
    [
      'objects',
      { anyOf: [{ type: 'object' }, { type: 'object' }] },
      '{"a":1}',
      { a: 1 },
    ],
    ['a string or a number', { anyOf: [text, { type: 'number' }] }, '5', 5],
  ])('reads %s', (_case, schema, given, expected) => {
    expect(valueOf(given, schema, 'flag')).toEqual(expected);
  });
});
