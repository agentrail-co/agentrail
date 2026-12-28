import type { ReopenRange } from '../../ports/linking-engine.js';

/** One pending call, as the count of what a whole link of it alone would hold reads it. */
export interface CallToCount {
  readonly receivedAtMs: number;
  /** The events it brought that no run has linked. */
  readonly newEvents: number;
  /** Where a journey those events could join without a shared key lies. */
  readonly ranges: readonly ReopenRange[];
  /** The join keys its events hold, by their SHA-256. */
  readonly keySha256s: readonly string[];
  /** The open journeys holding one of those keys, a row a key and journey. */
  readonly joins: readonly KeyHolder[];
}

/** An open journey near these calls, by its row's own counts. */
export interface JourneyNearby {
  readonly id: string;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly last_received_at: Date;
  readonly events: number;
}

/** A journey holding a join key, open when the first of these calls was received. */
export interface KeyHolder {
  readonly journey_id: string;
  readonly last_received_at: Date;
  readonly events: number;
}

/**
 * Of these calls, from the first, those whose events a run holds at once with
 * every journey they join: past that it would be refused, and read again at
 * half as many. The first is always one, since alone it links beside a journey
 * too long to reopen.
 */
export function callsOneRunHolds<Call extends CallToCount>(
  calls: readonly Call[],
  most: { readonly events: number; readonly journeys: number },
): Call[] {
  const joined = new Set<string>();
  let events = 0;
  const past = calls.findIndex((call) => {
    events += call.newEvents;
    for (const journey of call.joins)
      if (!joined.has(journey.journey_id)) {
        joined.add(journey.journey_id);
        events += journey.events;
      }
    return events > most.events || joined.size > most.journeys;
  });
  return calls.slice(0, past === -1 ? calls.length : Math.max(past, 1));
}

/**
 * How many of these calls, in order from the first, one run may link by
 * proofs: the first, which a whole link refused, and those right behind it
 * that linking one at a time would link by proofs too, to the same journeys.
 * The run ends before the first call that might not be:
 *
 * - One that might fit a whole link when its turn came, which gives it the
 *   inferred layer. It would not while the open journeys near it, and the
 *   call, hold more events than a run takes. A journey an earlier call joins
 *   is not counted: that call rebuilds it by proofs, which can take it apart.
 * - One that shares a join key with an earlier call, or whose journeys share
 *   one with that call's. Alone, each reads its own journeys; together, the
 *   proofs would weigh all that hold the key at once, and may judge it another
 *   way, as where two people sent it.
 * - One joining a journey that had settled by the time it was received. The
 *   run reads what is open from its first call, so it would reopen that
 *   journey, and proofs alone would drop its guessed steps.
 */
export function crowdedCalls(input: {
  readonly calls: readonly CallToCount[];
  readonly nearby: readonly JourneyNearby[];
  /** The keys each journey they join holds that another of those holds too. */
  readonly heldTogether: ReadonlyMap<
    string,
    readonly { readonly key_sha256: string }[]
  >;
  readonly windowMs: number;
  readonly eventsPerRun: number;
}): number {
  const { calls, nearby, heldTogether, windowMs, eventsPerRun } = input;
  const [first, ...behind] = calls;
  // A call with no event of its own is one a proof may have nothing to join
  // by (frames alone): it is tried, and reported, by itself.
  if (first === undefined || first.newEvents === 0)
    return Math.min(calls.length, 1);
  const keysReached = (call: CallToCount) => [
    ...call.keySha256s,
    ...call.joins.flatMap(({ journey_id }) =>
      (heldTogether.get(journey_id) ?? []).map((row) => row.key_sha256),
    ),
  ];
  const rebuilt = new Set<string>();
  const reached = new Set<string>();
  const take = (call: CallToCount) => {
    for (const key of keysReached(call)) reached.add(key);
    for (const { journey_id } of call.joins) rebuilt.add(journey_id);
  };
  take(first);
  let crowded = 1;
  for (const call of behind) {
    const settledBeforeMs = call.receivedAtMs - windowMs;
    if (
      keysReached(call).some((key) => reached.has(key)) ||
      call.joins.some(
        (journey) =>
          rebuilt.has(journey.journey_id) ||
          journey.last_received_at.getTime() < settledBeforeMs,
      )
    )
      return crowded;
    let held = call.newEvents;
    for (const journey of nearby)
      if (
        !rebuilt.has(journey.id) &&
        journey.last_received_at.getTime() >= settledBeforeMs &&
        call.ranges.some(
          (range) =>
            journey.end_ms >= range.fromMs && journey.start_ms <= range.toMs,
        )
      )
        held += journey.events;
    if (held <= eventsPerRun) return crowded;
    take(call);
    crowded += 1;
  }
  return crowded;
}
