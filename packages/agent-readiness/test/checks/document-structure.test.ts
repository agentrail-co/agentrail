import { expect, it } from 'vitest';
import { parseDocument } from '../../src/checks/foundations/document-structure.js';

/**
 * Far above what reading these pages takes, far below what they took when
 * every control's label was looked for, or read, anew.
 */
const LIMIT_MS = 15_000;

it.each([
  [
    'thousands of controls beside tens of thousands of labels',
    `<label for="c1">First</label><label for="c1">name</label>${Array.from(
      { length: 18_000 },
      (_, n) => `<a href="/p" id="c${String(n)}">Page ${String(n)}</a>`,
    ).join('')}${'<label for="other"></label>'.repeat(30_000)}`,
    ['Page 0', 'First name', 'Page 2'],
  ],
  [
    // As a label never closed: what follows it is inside it.
    'thousands of controls inside one label',
    `<label>Search ${'<i></i>'.repeat(35_000)}${'<input>'.repeat(5_000)}`,
    ['Search', 'Search', 'Search'],
  ],
  [
    'thousands of controls and labels of one name',
    `${'<input id="same">'.repeat(20_000)}${'<label for="same">x</label>'.repeat(20_000)}`,
    Array.from({ length: 3 }, () => Array(20_000).fill('x').join(' ')),
  ],
  [
    'thousands of controls named by one element',
    `<div id="name">Search ${'<i></i>'.repeat(35_000)}</div>${'<input aria-labelledby="name">'.repeat(5_000)}`,
    ['Search', 'Search', 'Search'],
  ],
])(
  'names the controls of a page with %s without reading the page for each',
  { timeout: 300_000 },
  (_, html, names) => {
    // Fails if someone looks through the page for each control's label, or
    // reads one label's text again for each control it names: nothing else
    // runs meanwhile, so the scan's deadline passes unseen.
    const started = performance.now();
    const { controls } = parseDocument(
      `<!doctype html><body>${html}`,
      'https://example.com/',
    );
    expect(performance.now() - started).toBeLessThan(LIMIT_MS);
    expect(controls.slice(0, 3)).toEqual(names);
  },
);
