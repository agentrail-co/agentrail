import { describe, expect, it } from 'vitest';

import {
  callsOneRunHolds,
  crowdedCalls,
  type CallToCount,
  type JourneyNearby,
} from '../../src/modules/journey-linking/crowded-calls.js';

const MINUTE = 60_000;

/** A call of one event at `atMs`, reaching a second either side of it. */
function call(atMs: number, overrides: Partial<CallToCount> = {}): CallToCount {
  return {
    receivedAtMs: atMs,
    newEvents: 1,
    ranges: [{ fromMs: atMs - 1_000, toMs: atMs + 1_000 }],
    keySha256s: [],
    joins: [],
    ...overrides,
  };
}

/** A journey from 0 to `endMs`, last received as it ended. */
function journey(id: string, events: number, endMs: number): JourneyNearby {
  return {
    id,
    events,
    start_ms: 0,
    end_ms: endMs,
    last_received_at: new Date(endMs),
  };
}

/** An open journey holding these keys, last received at that time. */
function holder(id: string, keys: readonly string[], receivedAtMs: number) {
  return {
    journey_id: id,
    keys,
    last_received_at: new Date(receivedAtMs),
    events: 1,
  };
}

function crowded(
  calls: readonly CallToCount[],
  nearby: readonly JourneyNearby[],
  holders: readonly ReturnType<typeof holder>[] = [],
) {
  const heldTogether = new Map(
    holders.map((one) => [
      one.journey_id,
      one.keys
        .filter((key) =>
          holders.some((other) => other !== one && other.keys.includes(key)),
        )
        .map((key_sha256) => ({ key_sha256 })),
    ]),
  );
  return crowdedCalls({
    calls: calls.map((one) => ({
      ...one,
      joins: holders.filter((held) =>
        held.keys.some((key) => one.keySha256s.includes(key)),
      ),
    })),
    nearby,
    heldTogether,
    windowMs: 30 * MINUTE,
    eventsPerRun: 10,
  });
}

describe('which calls one proofs-only run may link', () => {
  // Fails if someone takes calls past the first that fits (it would lose the
  // inferred layer), skips over it, or counts a call as crowded when it and
  // the journeys near it come to exactly what a run takes.
  it('takes the calls that cannot fit a run on their own, up to the first that can', () => {
    const near = [journey('a', 6, 10_000), journey('b', 4, 5_000)];
    // 1 + 6 + 4 = 11 at 1 s and 2 s; 1 + 6 = 7 at 8 s; 11 again at 3 s.
    expect(
      crowded([call(1_000), call(2_000), call(8_000), call(3_000)], near),
    ).toBe(2);
    expect(crowded([call(1_000), call(2_000)], [journey('a', 9, 9_000)])).toBe(
      1,
    );
  });

  // Fails if someone reads each call's quiet time from the first call: a
  // journey that settled before a later call is not reopened by it, so that
  // call may fit.
  it('leaves out a journey that had settled when a later call was received', () => {
    const settled = journey('a', 10, MINUTE);
    const at = (minutes: number, more = 0) =>
      call(MINUTE, { receivedAtMs: minutes * MINUTE + more });
    expect(crowded([at(10), at(31)], [settled])).toBe(2);
    expect(crowded([at(10), at(31, 1)], [settled])).toBe(1);
  });

  // Fails if someone counts a journey that an earlier call of the run joins,
  // the first call or a later one: its proofs can take the journey apart, and
  // a call that then fits would lose the inferred layer.
  it('does not count on a journey an earlier call may take apart', () => {
    const near = [journey('a', 10, 10_000)];
    const keyed = call(2_000, { keySha256s: ['k'] });
    const plain = [call(3_000), call(4_000)] as const;
    const beside = [holder('a', ['k'], 10_000)];
    expect(crowded([keyed, ...plain], near, beside)).toBe(1);
    expect(crowded([plain[0], keyed, plain[1]], near, beside)).toBe(2);
    const elsewhere = [holder('far', ['k'], 10_000)];
    expect(crowded([plain[0], keyed, plain[1]], near, elsewhere)).toBe(3);
  });

  // Fails if someone links together two calls that share a key or a journey,
  // or whose journeys share a key neither call holds: the proofs then weigh
  // every step holding that key at once, where a run a call would weigh some.
  it('ends before a call that shares a key with an earlier one, or whose journeys do', () => {
    const near = [journey('crowd', 10, 10_000)];
    const keyed = (key: string) => call(2_000, { keySha256s: [key] });
    const other = call(1_000, { keySha256s: ['other'] });
    expect(crowded([other, keyed('a'), keyed('b')], near)).toBe(3);
    expect(crowded([other, keyed('a'), keyed('a')], near)).toBe(2);
    expect(
      crowded([other, keyed('a'), keyed('b')], near, [
        holder('one', ['a', 'both'], 10_000),
        holder('two', ['b', 'both'], 10_000),
      ]),
    ).toBe(2);
    expect(
      crowded([other, keyed('a'), keyed('b')], near, [
        holder('one', ['a', 'b'], 10_000),
      ]),
    ).toBe(2);
  });

  // Fails if someone lets a run reopen, for a later call, a journey that had
  // settled for it but not for the first: proofs alone would drop the steps
  // it holds by inference.
  it('ends before a call that joins a journey settled for it alone', () => {
    const near = [journey('crowd', 10, 10 * MINUTE)];
    const calls = [
      call(10 * MINUTE, { receivedAtMs: 20 * MINUTE }),
      call(10 * MINUTE, { receivedAtMs: 35 * MINUTE, keySha256s: ['k'] }),
    ];
    const lastAt = (at: number) => [holder('far', ['k'], at)];
    expect(crowded(calls, near, lastAt(5 * MINUTE))).toBe(2);
    expect(crowded(calls, near, lastAt(5 * MINUTE - 1))).toBe(1);
  });

  // Fails if someone links calls beside one that brought no event: a call of
  // frames alone is skipped and reported by itself, and in a run with others
  // its frames would be dropped without a word.
  it('tries a call that brought no event by itself', () => {
    const near = [journey('a', 10, 10_000)];
    expect(
      crowded([call(1_000, { newEvents: 0, ranges: [] }), call(2_000)], near),
    ).toBe(1);
  });
});

describe('which calls one run holds with the journeys they join', () => {
  // Fails if someone takes calls past what a run may hold, whose keys are then
  // all read for a run that would be refused; counts twice a journey two calls
  // join; or leaves out the first call, which links alone beside a journey too
  // long to reopen.
  it('stops before the call that passes a limit, and always takes the first', () => {
    const joining = (id: string, events: number) =>
      call(1_000, { joins: [{ ...holder(id, [], 1_000), events }] });
    const calls = [joining('x', 4), joining('x', 4), joining('y', 5)];
    const held = (events: number, journeys: number) =>
      callsOneRunHolds(calls, { events, journeys }).length;
    // 3 events of their own, 4 in x and 5 in y.
    expect(held(12, 2)).toBe(3);
    expect(held(11, 2)).toBe(2);
    expect(held(12, 1)).toBe(2);
    expect(held(1, 0)).toBe(1);
  });
});
