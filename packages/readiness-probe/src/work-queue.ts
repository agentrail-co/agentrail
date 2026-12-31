import TinyQueue from 'tinyqueue';

interface Waiting<T> {
  readonly item: T;
  /** Its place in line: of two that rank the same, the first added goes first. */
  readonly place: number;
}

/**
 * What a scan has still to read, best first. A site can queue hundreds of
 * thousands of addresses (one sitemap lists up to 50,000), so adding and
 * taking must not walk the queue: while they do, nothing else runs, not the
 * deadline nor the signal that stops the scan.
 *
 * `rank` may read what changes as the scan goes (how many pages a surface
 * already had), as long as that part is the same for every item of one
 * `group`: a group is a heap, whose order must hold while its items wait, and
 * only the best of each group are compared anew at every take.
 */
export class WorkQueue<T> {
  private readonly groups = new Map<string, TinyQueue<Waiting<T>>>();
  private added = 0;

  constructor(
    private readonly group: (item: T) => string,
    private readonly rank: (a: T, b: T) => number,
  ) {}

  add(item: T): void {
    const key = this.group(item);
    let group = this.groups.get(key);
    if (!group) {
      group = new TinyQueue<Waiting<T>>([], (a, b) => this.compare(a, b));
      this.groups.set(key, group);
    }
    group.push({ item, place: this.added++ });
  }

  /** Removes and returns the best item, when `accept` takes it. */
  take(accept: (item: T) => boolean = () => true): T | undefined {
    let best: { first: Waiting<T>; group: TinyQueue<Waiting<T>> } | undefined;
    for (const group of this.groups.values()) {
      const first = group.peek();
      if (first && (!best || this.compare(first, best.first) < 0))
        best = { first, group };
    }
    if (!best || !accept(best.first.item)) return undefined;
    best.group.pop();
    return best.first.item;
  }

  private compare(a: Waiting<T>, b: Waiting<T>): number {
    return this.rank(a.item, b.item) || a.place - b.place;
  }
}
