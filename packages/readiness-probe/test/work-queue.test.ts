import { expect, it } from 'vitest';
import { WorkQueue } from '../src/work-queue.js';

it('gives the best item by what the scan has read so far, the first added of equals, and keeps one it was not allowed to give', () => {
  // Fails if someone ranks across surfaces only when an item is added (a
  // surface read more would keep its old turn), drops the first-come order of
  // equals, or removes an item the caller's stage does not accept.
  const read = { docs: 0, site: 0 };
  type Page = { surface: 'docs' | 'site'; depth: number; name: string };
  const queue = new WorkQueue<Page>(
    (page) => page.surface,
    (a, b) => read[a.surface] - read[b.surface] || a.depth - b.depth,
  );
  for (const page of [
    { surface: 'site', depth: 2, name: 'site deep' },
    { surface: 'site', depth: 1, name: 'site first' },
    { surface: 'site', depth: 1, name: 'site second' },
    { surface: 'site', depth: 1, name: 'site third' },
    { surface: 'site', depth: 1, name: 'site fourth' },
    { surface: 'docs', depth: 1, name: 'docs first' },
    { surface: 'docs', depth: 1, name: 'docs second' },
  ] as const)
    queue.add(page);

  expect(queue.take((page) => page.depth > 1)).toBeUndefined();
  const order: string[] = [];
  for (let page = queue.take(); page; page = queue.take()) {
    order.push(page.name);
    read[page.surface]++;
  }
  expect(order).toEqual([
    'site first',
    'docs first',
    'site second',
    'docs second',
    'site third',
    'site fourth',
    'site deep',
  ]);
});
