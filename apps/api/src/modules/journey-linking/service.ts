import { createHash } from 'node:crypto';

import type { DatabaseRuntime, JourneySurface } from '@agentrail/db';
import { joinKeysOf } from '@agentrail/journey-linker';
import {
  clientAddress,
  linkageEventSchema,
  type LinkageEvent,
} from '@agentrail/capture-schema';

import {
  accessContextService,
  type AccessContextService,
} from '../../access/access-context-service.js';
import type {
  LinkRefusal,
  LinkingEngine,
  ReopenReach,
} from '../../ports/linking-engine.js';
import { rawCrawlerOf, traceDeciding } from './actors.js';
import { storedBehaviourOf, storedIdentityOf } from './behaviour.js';
import {
  diffReopenedJourneys,
  journeySnapshotsOf,
  replacingStale,
} from './diff.js';
import { callsOneRunHolds, crowdedCalls } from './crowded-calls.js';
import { chooseFrameBatches } from './frames.js';
import {
  coverageOf,
  journeysOf,
  revisionsOf,
  type Placement,
  type StepDriver,
} from './output.js';
import {
  deleteJourneys,
  deleteWindowLimit,
  READ_PAGE,
  findLatestRunId,
  findLinkedEventIds,
  countLiveSourcesBySurface,
  IDS_PER_READ,
  findHoldersOfKeys,
  findKeysHeldTogether,
  findKeysOfOpenJourneys,
  findLiveWorkspaceLinking,
  findOpenJourneyIdsByEventPage,
  findOpenJourneyIdsByKeyPage,
  findOpenJourneyIdsNearPage,
  findOpenJourneysNearPage,
  findPendingCall,
  findPendingCallsPage,
  findStaleJourneys,
  findWindowLimit,
  findWorkspacesWithPendingCalls,
  hasPendingCalls,
  insertCoverage,
  insertJourneyKeys,
  insertJourneys,
  insertMembers,
  insertRevisions,
  insertRun,
  lockRunWrites,
  markCallsLinked,
  newestRawCall,
  raiseWindowLimit,
  readJourneySnapshots,
  readPgSnapshot,
  recordLinkingInputDifference,
  saveWindowLimit,
  sumJourneyEvents,
} from './repository.js';
import {
  projectTelemetry,
  telemetryByJourney,
} from './telemetry-projection.js';
import {
  findPendingTelemetryWork,
  markTelemetryWorkLinked,
} from './telemetry-repository.js';
import {
  readTelemetry,
  selectTelemetryWork,
  TELEMETRY_LIMITS,
} from './telemetry-snapshot.js';
import {
  rawStoreFor,
  type ClickHouseSettledJourneysWriter,
  type RawStoreReader,
} from '../../adapters/raw-store/index.js';
import type { QueueBacklogProbe } from '../../ports/queue-backlog-probe.js';
import {
  flushSettledJourneysAfterCommit,
  type FlushSettledJourneysResult,
  type SettledPruneReader,
} from './settled-flush.js';
import {
  readsClickHouse,
  type RawCallBound,
  type RawEventStore,
} from '../../ports/raw-event-store.js';
import {
  compareLinkingInputs,
  verifyCallCounts,
  type ComparisonFailure,
  type LinkingInputComparison,
  type LinkingInputs,
} from './raw-input-comparison.js';
import { withDatabaseErrorTranslation } from '../../errors/database-error.js';
import { InvariantViolationError } from '../../errors/index.js';
import { listHarnessOf } from './identity.js';
import { addMember, noMemberFacts, rawFactsOf } from './raw-facts.js';
import {
  MAX_CALLS_PER_RUN_DEFAULT,
  NEW_EVENTS_PER_RUN,
  TARGET_EVENTS_PER_RUN_DEFAULT,
} from './run-limits.js';
import {
  findWorkspacesLinkedSince,
  hasWorkReceivedBy,
} from './stall-repository.js';
import { summaryOf } from './summary.js';

/**
 * The SHA-256 a join key is stored and found by. A key holds an id as its
 * source sent it, which nothing bounds, and PostgreSQL indexes at most
 * 2,704 bytes; keys are only compared, so their hashes do the same work.
 */
function joinKeySha256(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/**
 * The join keys these events hold, and the traces of this telemetry work, by
 * their SHA-256, each once: what a proof could join them to a journey by.
 */
function joinKeySha256sOf(
  events: readonly LinkageEvent[],
  work: readonly { readonly trace_id: string }[],
): string[] {
  return [
    ...new Set([
      ...events.flatMap(joinKeysOf),
      ...work
        .filter((group) => group.trace_id !== '')
        .map((group) => `trace:${group.trace_id}`),
    ]),
  ].map(joinKeySha256);
}

/** The traces these steps are in. */
function tracesOf(events: readonly LinkageEvent[]): Set<string> {
  return new Set(
    events.flatMap((event) =>
      event.span === null ? [] : [event.span.traceId],
    ),
  );
}

/**
 * The requests these steps decide for the rest of (`traceDeciding`): by the
 * edge's step, or by one that shows its caller, on any surface. A browser's
 * step is no part of the request, and decides none of it.
 */
function tracesDecidedBy(events: readonly LinkageEvent[]): Set<string> {
  return tracesOf(
    events.filter(
      (event) => event.surface !== 'browser' && traceDeciding(event) === null,
    ),
  );
}

export interface WorkspaceScope {
  readonly orgId: string;
  readonly workspaceId: string;
}

/** A keyset page of workspaces: those after a workspace id, in id order. */
export interface WorkspacePage {
  readonly after: string | null;
  readonly limit: number;
}

/**
 * What one step of the linking job tries. A step that cannot link hands back
 * the next, smaller thing to try (`fall-back`), each read from a fresh
 * snapshot, so a slow worker failure is never repeated inside one step.
 */
export type LinkAttempt =
  /** The earliest pending calls, at most this many, with the inferred layer. */
  | { readonly kind: 'whole'; readonly maxCalls: number }
  /**
   * One call a whole link would not take, by proofs alone, reopening only the
   * journeys sharing a join key with it: a proofs-only rebuild of a journey
   * reached by time would dissolve what the inferred layer joined there. With
   * it go the calls right behind it that a whole link would not take either,
   * each on its own (`crowdedCalls`): at most `maxCalls` in all, 1 for the
   * named call alone, and `CROWDED_CALLS_PER_RUN` where it is absent.
   */
  | {
      readonly kind: 'proofs-only';
      readonly callId: string;
      readonly maxCalls?: number | undefined;
    }
  /** One call no link will take: marked linked, joining nothing, and reported. */
  | {
      readonly kind: 'skip';
      readonly callId: string;
      readonly refusal: LinkRefusal;
      readonly detail: string;
    };

/**
 * How long a run that stored took, by phase, in milliseconds: reading and
 * linking before its write transaction, and the transaction itself, which
 * holds the workspace's run lock.
 */
export interface LinkTimings {
  readonly readLinkMs: number;
  readonly writeTxMs: number;
}

/**
 * Where a run's reading and linking went, in milliseconds, inside its
 * `readLinkMs`: its new events (from the raw store, less those PostgreSQL
 * already links), the open journeys they reach (PostgreSQL, and the raw
 * store's framed pages), those journeys' members (the raw store), and the
 * reopened journeys as stored (PostgreSQL), read while the worker links,
 * so those two overlap. The worker's time includes any wait for a free one
 * (`LINK_LIMITS.workers`). A stretch read again at half its calls adds each
 * read's time again; a phase the run never reached is 0.
 */
export interface LinkPhases {
  readonly readNewEventsMs: number;
  readonly readReachableMs: number;
  readonly readMembersMs: number;
  readonly readSnapshotsMs: number;
  readonly linkWorkerMs: number;
}

export type LinkOutcome =
  /** The workspace is deleted, or its organization is not active. */
  | { readonly kind: 'workspace-gone' }
  /** No call is waiting: an earlier run already linked them. */
  | { readonly kind: 'up-to-date' }
  /** The call this attempt named is no longer pending; others may be. */
  | { readonly kind: 'call-gone' }
  | ({
      readonly kind: 'linked';
      readonly runId: string;
      /** The calls it linked. */
      readonly calls: number;
      readonly events: number;
      readonly newEvents: number;
      readonly journeys: number;
      /** Reopened journeys it computed exactly as stored, and left as they were. */
      readonly unchangedJourneys: number;
      /** Reopened journeys it deleted: every other one it reopened. */
      readonly deletedJourneys: number;
      /** Journeys it inserted: every one it computed but those left. */
      readonly insertedJourneys: number;
      /** Whether this run left pending calls for the next: those after a gap. */
      readonly hasMoreCalls: boolean;
      /** The whole-window call cap this run started from; absent on `proofs-only`. */
      readonly maxCalls?: number;
    } & LinkTimings &
      LinkPhases)
  /** The linker would not take this attempt; nothing was stored. */
  | ({
      readonly kind: 'fall-back';
      readonly next: LinkAttempt;
      readonly refusal: LinkRefusal;
      /** The linker's own error or the counts, for the logs. */
      readonly detail: string;
      /** The whole-window call cap this attempt started from; absent on `proofs-only`. */
      readonly maxCalls?: number;
    } & LinkPhases)
  /** A call no link would take was marked linked and joined nothing. */
  | ({
      readonly kind: 'skipped';
      readonly runId: string;
      readonly refusal: LinkRefusal;
      readonly hasMoreCalls: boolean;
    } & LinkTimings);

export interface JourneyLinkingService {
  /**
   * Links the workspace's earliest pending calls with the journeys open to
   * them, from scratch, and stores the result in place of those journeys,
   * with who drove each browser step read from the frames it has. A reopened
   * journey that comes out exactly as stored is left as it was. Calls
   * after a gap longer than the window, or past a run's cap on new events,
   * are left for the next run. When the linker refuses, the answer names
   * the next attempt, which the caller makes as a step of its own: half the
   * calls down to one, then that call by proofs alone, with the calls right
   * behind it that no whole link would take either, then skipped. A refused
   * whole attempt remembers a smaller size (`rememberRefusal`) and holds it
   * for three times that refusal's duration; once the hold ends, each full
   * stored whole run doubles it back toward the normal size.
   */
  link(scope: WorkspaceScope, attempt?: LinkAttempt): Promise<LinkOutcome>;
  /**
   * Whether `link` would find a call: false exactly where it would answer
   * `up-to-date` or `workspace-gone`, by the same reads. A run is asked for on
   * this answer and asks again when it ends, so one that said yes where `link`
   * finds nothing would have the two wake each other for ever.
   */
  hasCallsToLink(scope: WorkspaceScope): Promise<boolean>;
  /** Workspaces with a call no run has linked, across tenants, a page at a time. */
  pendingWorkspaces(page: WorkspacePage): Promise<WorkspaceScope[]>;
  /**
   * Of these workspaces, in the order given, those stalled since `since`:
   * holding work a run could take that was received at or before it, and
   * having stored no run that started since. A quiet workspace's call that
   * has not waited that long yet is not a stall: its run may not have come
   * yet. The sweep's check, over the scopes it found pending.
   */
  workspacesStalledSince(
    scopes: readonly WorkspaceScope[],
    since: Date,
  ): Promise<WorkspaceScope[]>;
}

/**
 * Another run stored this workspace's journeys while this one was linking
 * them. Its read is out of date; a retry reads again and links what is left.
 */
export class LinkingSupersededError extends Error {
  override readonly name = 'LinkingSupersededError';
}

/**
 * The linker refused a call on its own and by proofs alone: input it cannot
 * read honestly, such as one span id on two events, or one too large for any
 * link. The call was skipped so it blocks nothing behind it; this reports
 * what was lost, since the run row alone would never reach anyone.
 */
export class JourneyLinkRefusedError extends Error {
  override readonly name = 'JourneyLinkRefusedError';
}

/**
 * Saving, updating, or clearing a workspace's remembered linking window size
 * failed. The refusal or stored run that triggered it still stands; this
 * reports the failure so it is never hidden.
 */
export class JourneyLinkingWindowLimitError extends Error {
  override readonly name = 'JourneyLinkingWindowLimitError';
}

/**
 * The link and the read of the reopened journeys beside it both failed; its
 * cause holds both failures.
 */
export class JourneyLinkAndReadFailedError extends Error {
  override readonly name = 'JourneyLinkAndReadFailedError';
}

/**
 * The link and the read beside it, once both have settled; a failure of
 * either is thrown only then. The worker has no way to be stopped, so a run
 * that ended at the read's failure would leave it linking, with its heap,
 * after Inngest had given the workspace's linking slot to the next run; and
 * a run that ended at the linker's would leave the read paging.
 */
export async function linkBesideRead<Linked, Read>(
  linking: Promise<Linked>,
  reading: Promise<Read>,
): Promise<[Linked, Read]> {
  const [linked, read] = await Promise.allSettled([linking, reading]);
  if (linked.status === 'rejected' && read.status === 'rejected')
    throw new JourneyLinkAndReadFailedError(
      'Linking the workspace and reading the journeys it reopened both failed',
      { cause: new AggregateError([linked.reason, read.reason]) },
    );
  if (linked.status === 'rejected') throw linked.reason;
  if (read.status === 'rejected') throw read.reason;
  return [linked.value, read.value];
}

const MINUTE_MS = 60_000;

/**
 * Multiple of a refused attempt's duration to hold the remembered window size
 * before full runs begin doubling it back up. Holding for three times the
 * refusal duration keeps probing larger windows to at most about a quarter of
 * the time whether a refusal took seconds or the full five-minute timeout.
 */
const WINDOW_LIMIT_HOLD_FACTOR = 3;

/**
 * Smallest window size saved for future runs. A tiny window that is refused
 * says more about the calls in it than about how many calls a run can take,
 * and saving 1 pins a busy workspace to single-call runs for the whole hold.
 * The fallback chain itself still halves down to 1; a workspace that genuinely
 * can take fewer than 16 calls pays up to four extra refusals per chain.
 */
const WINDOW_LIMIT_FLOOR = 16;

/**
 * Calls a proofs-only run looks at, to link beside the one it names those no
 * whole link would take either (`crowdedCalls`). Each is read before it is
 * known to be one, and the next run reads again those that were not, so this
 * is far under a whole run's: the longest row of them met on prod was 110
 * calls (27 December 2026).
 */
const CROWDED_CALLS_PER_RUN = 256;

/**
 * Events one run holds at most, new and reopened together with the signed-in
 * steps read beside them. Engines that score pairs bound that work separately.
 * New and reopened events are counted before a reopened
 * member is read, and the signed-in steps stop being read once they pass it,
 * so it keeps what the API reads bounded, and it is what bounds a link that
 * scores no pairs. A journey that never goes quiet
 * never settles, so runs can reopen it whole as it grows.
 */
export const EVENTS_PER_RUN = 25_000;

/**
 * The frames a run reads of one page view at most, and again after each
 * WebMCP tool call on its tab: its earliest whole batches
 * (`chooseFrameBatches`). The script records every mouse move, so a page a
 * person keeps open holds frames without bound, while a verdict needs
 * three clicks or ten key presses; a page view is judged on how it was
 * first used, and on how it was first used after each handoff. At the
 * script's 400 frames a batch this is 25 batches, minutes of a hand
 * moving.
 */
const FRAMES_PER_PAGE_VIEW = 10_000;

/**
 * The frames a run reads in all, past which it reads a shorter stretch of
 * calls, down to one, which falls back before the read with its counts. A
 * frame as PostgreSQL hands it to the API takes about 160 bytes of heap,
 * and about 360 in the linking worker, which holds the copy sent to it and
 * the one it reads for itself (measured 2026-11-04 on Node 24, one million
 * frames: 155 MB and 341 MB). So this many take about 160 MB in the API
 * and 360 MB of the worker, beside the run's events. These are estimates,
 * not a memory guarantee; frame payloads are read only after the chosen
 * batches fit this budget.
 */
const FRAMES_PER_RUN = 1_000_000;

/**
 * How far from a run's calls it looks for the edge half of a request. The
 * edge and the app server each send their own half within seconds, and an SDK
 * stops retrying within a minute.
 */
const REQUEST_HALVES_APART_MS = 10 * 60_000;

type PendingCall = Awaited<ReturnType<typeof findPendingCall>>[number];
type Executor = Parameters<typeof hasPendingCalls>[0];
type LinkingSettings = NonNullable<
  Awaited<ReturnType<typeof findLiveWorkspaceLinking>>
>;
type ReadAttempt = Exclude<LinkAttempt, { readonly kind: 'skip' }>;
type ReadContext = {
  readonly executor: Executor;
  readonly raw: RawEventStore;
  readonly parts?: LinkingInputs;
  /** Where the reads' time is added up (`timed`). */
  readonly phases: PhaseClock;
  readonly checkCalls: boolean;
  /**
   * `clickhouse` mode: unkeyed crawler visits are counted and not linked. A crawler-only call is never pending; a mixed call's
   * crawler events are dropped here, after its count check counted them, and
   * so are the app server's steps of a visit dropped at the edge.
   */
  readonly dropCrawlers: boolean;
};

/** The time a run has spent in each of its phases so far, unrounded. */
type PhaseClock = { -readonly [Phase in keyof LinkPhases]: number };

function phaseClock(): PhaseClock {
  return {
    readNewEventsMs: 0,
    readReachableMs: 0,
    readMembersMs: 0,
    readSnapshotsMs: 0,
    linkWorkerMs: 0,
  };
}

/** Adds what `work` took, settled either way, to its phase. */
async function timed<Result>(
  clock: PhaseClock,
  phase: keyof LinkPhases,
  work: () => Promise<Result>,
): Promise<Result> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    clock[phase] += performance.now() - started;
  }
}

function phasesOf(clock: PhaseClock): LinkPhases {
  return {
    readNewEventsMs: Math.round(clock.readNewEventsMs),
    readReachableMs: Math.round(clock.readReachableMs),
    readMembersMs: Math.round(clock.readMembersMs),
    readSnapshotsMs: Math.round(clock.readSnapshotsMs),
    linkWorkerMs: Math.round(clock.linkWorkerMs),
  };
}

/** A run's phases, from when it started and when its write began, to now. */
function elapsed(started: number, writing: number): LinkTimings {
  const finished = performance.now();
  return {
    readLinkMs: Math.round(writing - started),
    writeTxMs: Math.round(finished - writing),
  };
}

const counted = (n: number, one: string, many: string) =>
  `${String(n)} ${n === 1 ? one : many}`;

/** What a window past the events held: the counts an operator reads. */
function tooManyEventsDetail(
  stretch: {
    readonly callIds: readonly string[];
    readonly newEvents: number;
    readonly reopenedJourneys: number;
    readonly reopenedEvents: number;
    readonly witnesses: number;
  },
  eventsPerRun: number,
): string {
  const held = stretch.newEvents + stretch.reopenedEvents + stretch.witnesses;
  const beside =
    stretch.witnesses === 0
      ? ''
      : `, with ${counted(stretch.witnesses, 'signed-in step', 'signed-in steps')} read beside them`;
  return `The window holds ${String(held)} events, past the ${String(eventsPerRun)} a link takes: ${String(stretch.newEvents)} new in ${counted(stretch.callIds.length, 'call', 'calls')} and ${String(stretch.reopenedEvents)} in ${counted(stretch.reopenedJourneys, 'reopened journey', 'reopened journeys')}${beside}.`;
}

/** As `tooManyEventsDetail`, for a window whose chosen frames pass the run's. */
function tooManyFramesDetail(
  stretch: {
    readonly callIds: readonly string[];
    readonly openJourneyIds: readonly string[];
    readonly pageViews: number;
    readonly chosen: { readonly frames: number };
  },
  framesPerRun: number,
): string {
  return `The window holds ${String(stretch.chosen.frames)} frames of ${counted(stretch.pageViews, 'page view', 'page views')}, past the ${String(framesPerRun)} a link takes, in ${counted(stretch.callIds.length, 'call', 'calls')} and ${counted(stretch.openJourneyIds.length, 'reopened journey', 'reopened journeys')}.`;
}

/** As `tooManyEventsDetail`, for a window whose traces cannot all be read. */
function tooManySpansDetail(
  stretch: {
    readonly callIds: readonly string[];
    readonly openJourneyIds: readonly string[];
  },
  spansPerRun: number,
): string {
  return `The window's traces hold more than the ${String(spansPerRun)} spans a link reads, in ${counted(stretch.callIds.length, 'call', 'calls')} and ${counted(stretch.openJourneyIds.length, 'reopened journey', 'reopened journeys')}.`;
}

/**
 * What to try after a refusal: half the calls while there are several, by
 * the layer that was refused, then the one call by proofs alone if it was
 * only too large, then skipping it. A refusal of anything else is in the
 * input, and proofs would read it too.
 */
function nextAttempt(
  attempt: Exclude<LinkAttempt, { readonly kind: 'skip' }>,
  callIds: readonly string[],
  refusal: LinkRefusal,
  detail: string,
): LinkAttempt {
  const [callId] = callIds;
  if (callId === undefined)
    throw new InvariantViolationError('A refused stretch holds no call.');
  if (callIds.length > 1) {
    const maxCalls = Math.ceil(callIds.length / 2);
    return attempt.kind === 'whole'
      ? { kind: 'whole', maxCalls }
      : { kind: 'proofs-only', callId, maxCalls };
  }
  return attempt.kind === 'whole' && refusal === 'too-large'
    ? { kind: 'proofs-only', callId }
    : { kind: 'skip', callId, refusal, detail };
}

/**
 * Every row of a keyset-paged read, a bounded page at a time. The linker
 * needs its input whole, so nothing is cut; only each response is bounded.
 */
export async function readAll<Row>(
  page: (after: string | null) => Promise<Row[]>,
  keyOf: (row: Row) => string,
  size: number,
): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | null = null;
  for (;;) {
    // Sequential: each page starts after the last row of the one before.
    // eslint-disable-next-line no-await-in-loop
    const next = await page(after);
    rows.push(...next);
    const last = next.at(-1);
    if (next.length < size || last === undefined) return rows;
    after = keyOf(last);
  }
}

/**
 * Every row of a keyset-paged read over these values, read `size` values at
 * a time, each batch whole a page at a time, the batches' rows joined in
 * batch order. A run reaches tens of thousands of keys, events and journeys:
 * bound in one read, its `= any(...)` ran past PostgreSQL's 30 s statement
 * timeout on prod (Agentrail, 27 November 2026).
 */
export async function readAllInBatches<Row>(
  page: (values: readonly string[], after: string | null) => Promise<Row[]>,
  values: readonly string[],
  keyOf: (row: Row) => string,
  size: number,
): Promise<Row[]> {
  const rows: Row[] = [];
  for (let start = 0; start < values.length; start += size) {
    const batch = values.slice(start, start + size);
    // Sequential: a run's reads share one snapshot connection.
    // eslint-disable-next-line no-await-in-loop
    const batchRows = await readAll((after) => page(batch, after), keyOf, size);
    // One row at a time: a batch's rows, all its pages, can outgrow the
    // arguments one call takes.
    for (const row of batchRows) rows.push(row);
  }
  return rows;
}

/**
 * Every member of these journeys, read `size` journeys at a time, each batch
 * whole a page at a time, then in event id order as one read gives them.
 * One read of every journey a run reopens grows with the backlog: on prod in
 * November 2026, 13,000 journeys made PostgreSQL scan the whole journey
 * table, 58 s a page against its 30 s statement timeout, so every attempt
 * of the workspace failed.
 */
export async function readMembersInBatches<
  Row extends { readonly event_id: string },
>(
  page: (journeyIds: readonly string[], after: string | null) => Promise<Row[]>,
  journeyIds: readonly string[],
  size: number,
): Promise<Row[]> {
  const rows = await readAllInBatches(
    page,
    journeyIds,
    (row) => row.event_id,
    size,
  );
  // The stores order event ids by their UTF-8 bytes (`collate "C"`,
  // ClickHouse's String); a source may mint any id, so compare the bytes.
  return rows
    .map((row) => ({ row, key: Buffer.from(row.event_id, 'utf8') }))
    .sort((a, b) => Buffer.compare(a.key, b.key))
    .map(({ row }) => row);
}

/**
 * The earliest pending calls, up to the first gap longer than the window,
 * read oldest first a page at a time and no further than that gap: across
 * it every journey made before it has settled, so the calls after it are
 * linked by a later run, as they would have been had each run come on time.
 * It reads on across pages until the call that brings its new events to
 * `targetEvents`, or its `maxCalls`-th call, and stops before a call that
 * would take it past `maxEvents`, though never before its first call: the
 * calls after are linked by the next run, with the journeys this one stores
 * reopened. No page reads more calls than the stretch still has room for.
 */
async function earliestStretch(
  tx: Executor,
  scope: WorkspaceScope,
  limits: {
    readonly windowMs: number;
    readonly maxEvents: number;
    readonly targetEvents: number;
    readonly maxCalls: number;
  },
  size: number,
  bound: RawCallBound | undefined,
): Promise<PendingCall[]> {
  const stretch: PendingCall[] = [];
  let events = 0;
  let telemetryRecords = 0;
  let after: { receivedAt: Date; id: string } | null = null;
  for (;;) {
    const limit = Math.min(size, limits.maxCalls - stretch.length);
    // Sequential: each page starts after the last call of the one before.
    // eslint-disable-next-line no-await-in-loop
    const page = await findPendingCallsPage(tx, {
      ...scope,
      after,
      limit,
      bound,
    });
    for (const call of page) {
      const last = stretch.at(-1);
      if (
        last !== undefined &&
        (call.received_at.getTime() - last.received_at.getTime() >
          limits.windowMs ||
          events + call.pending_events > limits.maxEvents ||
          telemetryRecords + call.telemetry_records > 50_000)
      )
        return stretch;
      stretch.push(call);
      events += call.pending_events;
      telemetryRecords += call.telemetry_records;
      if (stretch.length === limits.maxCalls || events >= limits.targetEvents)
        return stretch;
    }
    const end = page.at(-1);
    if (page.length < limit || end === undefined) return stretch;
    after = { receivedAt: end.received_at, id: end.id };
  }
}

export function createJourneyLinkingService(deps: {
  readonly database: DatabaseRuntime['db'];
  /**
   * What links: Core's journey linker, or the engine an extension hands
   * in (`ApiExtension.linkingEngine`).
   */
  readonly engine: LinkingEngine;
  readonly rawReader?: RawStoreReader | undefined;
  /** Post-commit settled-journey flush to ClickHouse when configured. */
  readonly settledFlush?:
    | {
        readonly writer: ClickHouseSettledJourneysWriter;
        readonly queueBacklog: QueueBacklogProbe;
        /**
         * What the hot-window prune of a `clickhouse_settled` workspace checks
         * rows against before it deletes them; without it nothing is pruned.
         */
        readonly pruneReader?: SettledPruneReader;
        /** An outage the next flush rides out: the watermark stays. */
        readonly onDeferred: (context: {
          readonly orgId: string;
          readonly workspaceId: string;
          readonly runId: string;
          readonly err: Error;
        }) => void;
        /**
         * Any other failure of the flush, which the committed run survives
         * with the watermark unmoved: it is reported, never thrown.
         */
        readonly onFailed: (context: {
          readonly orgId: string;
          readonly workspaceId: string;
          readonly runId: string;
          readonly err: unknown;
        }) => void;
        readonly onOutcome?: (context: {
          readonly orgId: string;
          readonly workspaceId: string;
          readonly runId: string;
          readonly result: FlushSettledJourneysResult;
        }) => void;
      }
    | undefined;
  readonly observeRawInputComparison?: (
    comparison: LinkingInputComparison,
    runId: string,
    failure: ComparisonFailure | undefined,
  ) => void;
  /** Told of each call skipped: nothing else carries it to anyone. */
  readonly reportFailure: (error: Error) => void;
  /** The commit the API runs, recorded on each run; absent locally. */
  readonly commitSha?: string;
  readonly accessContext?: AccessContextService;
  /** Rows per read in a run's snapshot; smaller only in tests. */
  readonly readPage?: number;
  /** Calls a run starts from (`JOURNEY_LINKING_MAX_CALLS_PER_RUN`). */
  readonly maxCallsPerRun?: number;
  /** New events past which a run takes no further call (`JOURNEY_LINKING_TARGET_EVENTS_PER_RUN`). */
  readonly targetEventsPerRun?: number;
  /** New events one run links at most; smaller only in tests. */
  readonly newEventsPerRun?: number;
  /** Events one run links at most, new and reopened; smaller only in tests. */
  readonly eventsPerRun?: number;
  /** Calls a proofs-only run looks at, at most; fewer only in tests. */
  readonly crowdedCallsPerRun?: number;
  /** Frames one run reads of a page view at most; smaller only in tests. */
  readonly framesPerPageView?: number;
  /** Frames one run reads in all before it shortens its stretch; smaller only in tests. */
  readonly framesPerRun?: number;
  /** Production defaults bound raw ancestry independently of entry count. */
  readonly telemetrySpansPerTrace?: number;
  readonly telemetrySpansPerRun?: number;
  readonly now?: () => Date;
}): JourneyLinkingService {
  const {
    database: db,
    engine,
    rawReader,
    reportFailure,
    accessContext = accessContextService,
    readPage = READ_PAGE,
    maxCallsPerRun = MAX_CALLS_PER_RUN_DEFAULT,
    targetEventsPerRun = TARGET_EVENTS_PER_RUN_DEFAULT,
    newEventsPerRun = NEW_EVENTS_PER_RUN,
    eventsPerRun = EVENTS_PER_RUN,
    crowdedCallsPerRun = CROWDED_CALLS_PER_RUN,
    framesPerPageView = FRAMES_PER_PAGE_VIEW,
    framesPerRun = FRAMES_PER_RUN,
    now = () => new Date(),
  } = deps;
  const commitSha = deps.commitSha ?? null;
  const telemetryLimits = {
    perTrace: deps.telemetrySpansPerTrace ?? TELEMETRY_LIMITS.perTrace,
    perRun: deps.telemetrySpansPerRun ?? TELEMETRY_LIMITS.perRun,
  };

  /**
   * The open journeys a whole link reaches without a shared key: those
   * within the inferred layer's reach of one of the new events, and those
   * holding a page view whose frames these calls brought, since the frames
   * say who drove it.
   */
  async function openJourneysBeyondKeys(
    read: ReadContext,
    scope: WorkspaceScope,
    input: {
      readonly settledBefore: Date;
      readonly calls: readonly PendingCall[];
      readonly newEvents: readonly LinkageEvent[];
      readonly reach: ReopenReach;
    },
  ) {
    const { executor: tx, raw, parts } = read;
    const { settledBefore, calls, newEvents, reach } = input;
    const [firstRange, ...moreRanges] = reach.journeys(newEvents);
    const near =
      firstRange === undefined
        ? []
        : await readAll(
            (after) =>
              findOpenJourneyIdsNearPage(tx, {
                ...scope,
                settledBefore,
                ranges: [firstRange, ...moreRanges],
                after,
                limit: readPage,
              }),
            (row) => row.id,
            readPage,
          );
    const framedPages = (
      await readAll(
        (after) =>
          raw.framedPagesOfCalls(scope, {
            calls,
            after,
            limit: readPage,
          }),
        (row) => row.page_event_id,
        readPage,
      )
    ).map((row) => row.page_event_id);
    if (parts !== undefined) parts.framed_pages = framedPages;
    const byFrames = await readAllInBatches(
      (eventIds, after) =>
        findOpenJourneyIdsByEventPage(tx, {
          ...scope,
          settledBefore,
          eventIds,
          after,
          limit: readPage,
        }),
      framedPages,
      (row) => row.id,
      readPage,
    );
    return [...near, ...byFrames];
  }

  /**
   * The signed-in steps near a run's new events and along the held steps
   * those reach, on any address it holds, that it is not reopening, for the
   * crowded-address check alone: each trace that came in on one of those
   * addresses and named someone, its address and its account read together,
   * as no one step holds both. Without them, a shorter reach loses
   * the people who show an address is shared, and two strangers behind it
   * read as one agent. Proofs score no pairs, so nothing reads one there. It
   * stops once it holds more than `room`, which is already past the budget.
   */
  async function readWitnesses(
    raw: RawEventStore,
    scope: WorkspaceScope,
    input: {
      readonly proofsOnly: boolean;
      readonly settledBefore: Date;
      readonly newEvents: readonly LinkageEvent[];
      readonly heldEvents: readonly LinkageEvent[];
      readonly reach: ReopenReach;
      readonly reopenedJourneyIds: readonly string[];
      readonly room: number;
    },
  ): Promise<LinkageEvent[]> {
    const { proofsOnly, settledBefore, newEvents, reach } = input;
    if (proofsOnly) return [];
    const [firstRange, ...moreRanges] = reach.witnesses(
      newEvents,
      input.heldEvents,
    );
    if (firstRange === undefined) return [];
    const addresses = [
      ...new Set(
        input.heldEvents.flatMap((event) => clientAddress(event) ?? []),
      ),
    ];
    const witnesses: LinkageEvent[] = [];
    let after: string | null = null;
    for (;;) {
      // Sequential: each page starts after the last row of the one before.
      // eslint-disable-next-line no-await-in-loop
      const page = await raw.witnessSteps(scope, {
        settledBefore,
        ranges: [firstRange, ...moreRanges],
        addresses,
        reopenedJourneyIds: input.reopenedJourneyIds,
        after,
        limit: readPage,
      });
      witnesses.push(...page.map((row) => linkageEventSchema.parse(row.event)));
      const last = page.at(-1);
      if (
        page.length < readPage ||
        last === undefined ||
        witnesses.length > input.room
      )
        return witnesses;
      after = last.event_id;
    }
  }

  /** The stored members of these journeys, with their events. */
  function readMembers(
    raw: RawEventStore,
    scope: WorkspaceScope,
    journeyIds: readonly string[],
  ) {
    return readMembersInBatches(
      (batch, after) =>
        raw.memberEvents(scope, {
          journeyIds: batch,
          after,
          limit: readPage,
        }),
      journeyIds,
      readPage,
    );
  }

  /**
   * Read the calls' events, each with the call that first sent it, and
   * discard copies of members already linked.
   */
  async function readNewEvents(
    read: ReadContext,
    scope: WorkspaceScope,
    segment: readonly PendingCall[],
  ) {
    const { executor: tx, raw, checkCalls } = read;
    // A call may still have telemetry work after its events were linked.
    const calls = segment.filter((call) => call.linked_run_id === null);
    // A run of telemetry work alone has no events to read.
    if (calls.length === 0)
      return { events: [], callOf: new Map<string, string>() };
    const newRows = await readAll(
      (after) =>
        raw.eventsOfCalls(scope, {
          calls,
          after,
          limit: readPage,
        }),
      (row) => row.event_id,
      readPage,
    );
    const alreadyLinked = new Set<string>();
    if (checkCalls) {
      for (let at = 0; at < newRows.length; at += READ_PAGE) {
        // eslint-disable-next-line no-await-in-loop -- bound the member lookups to one page of ids
        const rows = await findLinkedEventIds(
          tx,
          scope,
          newRows.slice(at, at + READ_PAGE).map((row) => row.event_id),
        );
        for (const row of rows) alreadyLinked.add(row.event_id);
      }
    }
    const rows = newRows.filter((row) => !alreadyLinked.has(row.event_id));
    return {
      events: rows.map((row) => linkageEventSchema.parse(row.event)),
      callOf: new Map(rows.map((row) => [row.event_id, row.call_id])),
    };
  }

  async function readReachableJourneys(
    read: ReadContext,
    scope: WorkspaceScope,
    input: {
      readonly settledBefore: Date;
      readonly calls: readonly PendingCall[];
      readonly newEvents: readonly LinkageEvent[];
      readonly reach: ReopenReach;
      readonly proofsOnly: boolean;
      readonly selected: ReturnType<typeof selectTelemetryWork>;
    },
  ) {
    const { settledBefore, newEvents, proofsOnly, selected } = input;
    // The open journeys the new events could join through a proof: by a
    // key they share.
    const keySha256s = joinKeySha256sOf(newEvents, selected.work);
    // Calls that brought frames alone reach nothing by key. A journey two
    // batches of keys reach is reopened once, below.
    const byKey = await readAllInBatches(
      (batch, after) =>
        findOpenJourneyIdsByKeyPage(read.executor, {
          ...scope,
          settledBefore,
          keySha256s: batch,
          after,
          limit: readPage,
        }),
      keySha256s,
      (row) => row.id,
      readPage,
    );
    // Proofs stop there: rebuilt without the inferred layer, a journey
    // reached any other way would lose what that layer joined in it.
    const beyondKeys = proofsOnly
      ? []
      : await openJourneysBeyondKeys(read, scope, input);
    return [...new Set([...byKey, ...beyondKeys].map((row) => row.id))];
  }

  /** Of these traces, those a crawler opened near this stretch's calls. */
  async function openedByCrawlers(
    read: ReadContext,
    scope: WorkspaceScope,
    segment: readonly PendingCall[],
    traceIds: readonly string[],
  ): Promise<Set<string>> {
    if (traceIds.length === 0) return new Set();
    const received = segment.map((call) => call.received_at.getTime());
    return read.raw.crawlerTraces(scope, {
      traceIds,
      receivedFrom: new Date(Math.min(...received) - REQUEST_HALVES_APART_MS),
      receivedTo: new Date(Math.max(...received) + REQUEST_HALVES_APART_MS),
    });
  }

  /**
   * Of these traces, those no open journey holds. A journey that holds one
   * has a step of it from an earlier run, and what comes later joins it.
   */
  async function heldByNoJourney(
    read: ReadContext,
    scope: WorkspaceScope,
    settledBefore: Date,
    traceIds: ReadonlySet<string>,
  ): Promise<Set<string>> {
    const byKey = new Map(
      [...traceIds].map((traceId) => [
        joinKeySha256(`trace:${traceId}`),
        traceId,
      ]),
    );
    const held = await findKeysOfOpenJourneys(read.executor, {
      ...scope,
      settledBefore,
      keySha256s: [...byKey.keys()],
    });
    for (const row of held) byKey.delete(row.key_sha256);
    return new Set(byKey.values());
  }

  /**
   * The events without a crawler's visits: neither the edge's step nor, once
   * that is dropped, the app server's steps of the same request. With them
   * go the traces no step of this run and no open journey is left in, whose
   * telemetry says nothing of a journey.
   */
  async function withoutCrawlerVisits(
    read: ReadContext,
    scope: WorkspaceScope,
    input: {
      readonly segment: readonly PendingCall[];
      readonly settledBefore: Date;
      readonly events: readonly LinkageEvent[];
      readonly work: readonly { readonly trace_id: string }[];
    },
  ) {
    const visits: LinkageEvent[] = [];
    const linkable: LinkageEvent[] = [];
    for (const event of input.events)
      (rawCrawlerOf(event) === '' ? linkable : visits).push(event);
    // A request this run links by another of its steps keeps the rest.
    const linkedAnyway = tracesDecidedBy(linkable);
    // A span may come a call before its step, or after: its trace is asked
    // for as the step's is. A log outside any trace has none to ask for.
    const undecided = [
      ...linkable.map(traceDeciding),
      ...input.work.map((group) => group.trace_id),
    ].filter(
      (traceId): traceId is string =>
        traceId !== null && traceId !== '' && !linkedAnyway.has(traceId),
    );
    const opened = await openedByCrawlers(read, scope, input.segment, [
      ...new Set(undecided),
    ]);
    const droppedTraces = await heldByNoJourney(
      read,
      scope,
      input.settledBefore,
      new Set([...opened, ...tracesOf(visits)]),
    );
    const newEvents = linkable.filter((event) => {
      const traceId = traceDeciding(event);
      return (
        traceId === null || !opened.has(traceId) || !droppedTraces.has(traceId)
      );
    });
    // The run reads a kept step's trace, a browser's too, so its telemetry
    // stays with it.
    for (const traceId of tracesOf(newEvents)) droppedTraces.delete(traceId);
    return {
      newEvents,
      crawlerEvents: visits.length,
      crawlerServerEvents: linkable.length - newEvents.length,
      droppedTraces,
    };
  }

  async function readPendingInputs(
    read: ReadContext,
    scope: WorkspaceScope,
    segment: readonly PendingCall[],
    settledBefore: Date,
  ) {
    const { executor: tx, raw, checkCalls, parts } = read;
    const callIds = segment.map((call) => call.id);
    if (checkCalls) await verifyCallCounts(raw, scope, segment);
    const pendingWork = await findPendingTelemetryWork(tx, scope, callIds);
    const { events: unique } = await timed(read.phases, 'readNewEventsMs', () =>
      readNewEvents(read, scope, segment),
    );
    // Counts were checked before the store kept the first copy across calls.
    const duplicatesDropped = checkCalls
      ? segment.reduce((sum, call) => sum + call.pending_events, 0) -
        unique.length
      : 0;
    const { newEvents, crawlerEvents, crawlerServerEvents, droppedTraces } =
      read.dropCrawlers
        ? await timed(read.phases, 'readNewEventsMs', () =>
            withoutCrawlerVisits(read, scope, {
              segment,
              settledBefore,
              events: unique,
              work: pendingWork,
            }),
          )
        : {
            newEvents: unique,
            crawlerEvents: 0,
            crawlerServerEvents: 0,
            droppedTraces: new Set<string>(),
          };
    if (parts !== undefined) parts.new_events = newEvents;
    // Before any span is counted: a dropped request's take none of the
    // run's budget, reach no journey and leave no diagnostic.
    const work = pendingWork.filter(
      (group) => !droppedTraces.has(group.trace_id),
    );
    const counts = await raw.countTelemetrySpans(scope, [
      ...new Set(work.map((group) => group.trace_id)),
    ]);
    if (parts !== undefined) parts.span_counts = [...counts];
    return {
      callIds,
      onlyFrames: unique.length === 0 && pendingWork.length === 0,
      selected: selectTelemetryWork(work, counts, telemetryLimits),
      droppedWork: pendingWork.filter((group) =>
        droppedTraces.has(group.trace_id),
      ),
      newEvents,
      duplicatesDropped,
      crawlerEvents,
      crawlerServerEvents,
    };
  }

  /**
   * A stretch of pending calls, the journeys they can reopen and their
   * members, and the batches of frames the run would read. The frames
   * themselves are read only after the stretch fits the run's budget.
   */
  async function readStretch(
    read: ReadContext,
    scope: WorkspaceScope,
    segment: readonly [PendingCall, ...PendingCall[]],
    windowMs: number,
    reach: ReopenReach,
    proofsOnly: boolean,
  ) {
    const { executor: tx, raw, parts } = read;
    const [first] = segment;
    // A journey settles by what arrived, even if the job runs much later.
    const settledBefore = new Date(first.received_at.getTime() - windowMs);
    const {
      callIds,
      onlyFrames,
      selected,
      droppedWork,
      newEvents,
      duplicatesDropped,
      crawlerEvents,
      crawlerServerEvents,
    } = await readPendingInputs(read, scope, segment, settledBefore);
    // Only a whole link reaches the page view of a call that brought frames alone.
    if (proofsOnly && onlyFrames)
      return {
        kind: 'past-budget',
        callIds,
        detail: 'The call brought only frames, which only a whole link reads.',
      } as const;
    const reachable = await timed(read.phases, 'readReachableMs', () =>
      readReachableJourneys(read, scope, {
        settledBefore,
        calls: segment,
        newEvents,
        reach,
        proofsOnly,
        selected,
      }),
    );
    // What the run would link, counted from the journeys' own counts
    // before any of their events is read.
    const reachableEvents =
      reachable.length === 0
        ? 0
        : await sumJourneyEvents(tx, { ...scope, journeyIds: reachable });
    // A call on proofs alone that a journey too long to reopen shares a
    // session with links on its own, as a journey of its own: its session
    // would otherwise skip every call until the journey settled.
    // Several calls are first read again at half as many.
    const standsAlone =
      proofsOnly &&
      callIds.length === 1 &&
      newEvents.length + reachableEvents > eventsPerRun;
    const openJourneyIds = standsAlone ? [] : reachable;
    if (parts !== undefined) parts.reopened_journey_ids = openJourneyIds;
    const reopenedEvents = standsAlone ? 0 : reachableEvents;
    const held = {
      callIds,
      newEvents: newEvents.length,
      reopenedJourneys: openJourneyIds.length,
      reopenedEvents,
      witnesses: 0,
    };
    if (newEvents.length + reopenedEvents > eventsPerRun)
      return {
        kind: 'past-budget',
        callIds,
        detail: tooManyEventsDetail(held, eventsPerRun),
      } as const;
    const members = await timed(read.phases, 'readMembersMs', () =>
      readMembers(raw, scope, openJourneyIds),
    );
    const memberEvents = members.map((row) =>
      linkageEventSchema.parse(row.event),
    );
    if (parts !== undefined) parts.member_events = members;
    const events = [...newEvents, ...memberEvents];
    const witnesses = await readWitnesses(raw, scope, {
      proofsOnly,
      settledBefore,
      newEvents,
      heldEvents: events,
      reach,
      reopenedJourneyIds: openJourneyIds,
      room: eventsPerRun - events.length,
    });
    if (parts !== undefined) parts.witnesses = witnesses;
    if (events.length + witnesses.length > eventsPerRun)
      return {
        kind: 'past-budget',
        callIds,
        detail: tooManyEventsDetail(
          { ...held, witnesses: witnesses.length },
          eventsPerRun,
        ),
      } as const;
    // The batches of every page view the run links, by the page view: what
    // is known of them before their frames are read.
    const pageViews = engine.pageViewsOf(events);
    const batches =
      pageViews.length === 0
        ? []
        : await readAll(
            (after) =>
              raw.frameBatchFacts(scope, {
                pageEventIds: pageViews,
                after,
                limit: readPage,
              }),
            (row) => row.batch_id,
            readPage,
          );
    if (parts !== undefined) parts.frame_batch_facts = batches;
    return {
      kind: 'fits',
      duplicatesDropped,
      crawlerEvents,
      crawlerServerEvents,
      selected,
      droppedWork,
      callIds,
      settledBefore,
      newEvents,
      openJourneyIds,
      members,
      memberEvents,
      witnesses,
      pageViews: pageViews.length,
      chosen: chooseFrameBatches(
        batches,
        framesPerPageView,
        engine.handoffCutsOf(
          events,
          new Set(batches.map((batch) => batch.page_event_id)),
        ),
      ),
    } as const;
  }

  /** These calls' events a run would link, by the call that first sent each. */
  async function linkableEventsByCall(
    read: ReadContext,
    scope: WorkspaceScope,
    calls: readonly PendingCall[],
    settledBefore: Date,
  ) {
    const { events, callOf } = await readNewEvents(read, scope, calls);
    const { newEvents } = read.dropCrawlers
      ? await withoutCrawlerVisits(read, scope, {
          segment: calls,
          settledBefore,
          events,
          work: [],
        })
      : { newEvents: events };
    return Map.groupBy(newEvents, (event) => callOf.get(event.id));
  }

  /**
   * Whether these calls, read together, keep a step that its own call, read
   * alone, drops: an app server's, in a crawler's request that only a later
   * call decides by another step (`withoutCrawlerVisits`). Counted by it, that
   * call could look crowded where it fits a whole link.
   */
  async function keepsACrawlersStep(
    read: ReadContext,
    scope: WorkspaceScope,
    calls: readonly PendingCall[],
    eventsOf: Awaited<ReturnType<typeof linkableEventsByCall>>,
  ): Promise<boolean> {
    const decidedLater = new Set<string>();
    const kept = new Set<string>();
    for (const call of calls.toReversed()) {
      const own = eventsOf.get(call.id) ?? [];
      const decided = tracesDecidedBy(own);
      for (const traceId of own.map(traceDeciding))
        if (
          traceId !== null &&
          !decided.has(traceId) &&
          decidedLater.has(traceId)
        )
          kept.add(traceId);
      for (const traceId of decided) decidedLater.add(traceId);
    }
    const opened = await openedByCrawlers(read, scope, calls, [...kept]);
    return opened.size > 0;
  }

  /**
   * How many of these calls, from the first, one proofs-only run may link
   * (`crowdedCalls`): the open journeys near them and those holding their
   * keys are each read once, however many calls there are.
   */
  async function countCrowded(
    read: ReadContext,
    scope: WorkspaceScope,
    calls: readonly PendingCall[],
    limits: {
      readonly settledBefore: Date;
      readonly windowMs: number;
      readonly reach: ReopenReach;
    },
  ): Promise<number> {
    const { executor: tx, phases } = read;
    const { settledBefore, windowMs, reach } = limits;
    const eventsOf = await timed(phases, 'readNewEventsMs', () =>
      linkableEventsByCall(read, scope, calls, settledBefore),
    );
    if (
      read.dropCrawlers &&
      (await timed(phases, 'readNewEventsMs', () =>
        keepsACrawlersStep(read, scope, calls, eventsOf),
      ))
    )
      return 1;
    const [firstRange, ...moreRanges] = reach.journeys(
      [...eventsOf.values()].flat(),
    );
    // An engine that reaches nothing by time refuses no call for its crowd.
    if (firstRange === undefined) return 1;
    return timed(phases, 'readReachableMs', async () => {
      const nearby = await readAll(
        (after) =>
          findOpenJourneysNearPage(tx, {
            ...scope,
            settledBefore,
            ranges: [firstRange, ...moreRanges],
            after,
            limit: readPage,
          }),
        (row) => row.id,
        readPage,
      );
      const work = Map.groupBy(
        await findPendingTelemetryWork(
          tx,
          scope,
          calls.map((call) => call.id),
        ),
        (group) => group.call_id,
      );
      const keySha256sOf = new Map(
        calls.map((call) => [
          call.id,
          joinKeySha256sOf(
            eventsOf.get(call.id) ?? [],
            work.get(call.id) ?? [],
          ),
        ]),
      );
      const holdersOf = Map.groupBy(
        await findHoldersOfKeys(tx, {
          ...scope,
          settledBefore,
          keySha256s: [...new Set([...keySha256sOf.values()].flat())],
        }),
        (row) => row.key_sha256,
      );
      const toCount = calls.map((call) => {
        const events = eventsOf.get(call.id) ?? [];
        const keySha256s = keySha256sOf.get(call.id) ?? [];
        return {
          receivedAtMs: call.received_at.getTime(),
          newEvents: events.length,
          ranges: reach.journeys(events),
          keySha256s,
          joins: keySha256s.flatMap((key) => holdersOf.get(key) ?? []),
        };
      });
      const held = callsOneRunHolds(toCount, {
        events: eventsPerRun,
        journeys: IDS_PER_READ,
      });
      if (held.length === 1) return 1;
      const joined = new Set(
        held.flatMap((call) => call.joins.map((row) => row.journey_id)),
      );
      const heldTogether =
        joined.size < 2
          ? []
          : await findKeysHeldTogether(tx, {
              ...scope,
              journeyIds: [...joined],
            });
      return crowdedCalls({
        calls: held,
        nearby,
        heldTogether: Map.groupBy(heldTogether, (row) => row.journey_id),
        windowMs,
        eventsPerRun,
      });
    });
  }

  /**
   * The calls a proofs-only attempt links: the one it names, and those right
   * behind it that no whole link would take either. In a burst every call has
   * the same crowd of open journeys around it, and finding that out for each,
   * before a run of its own, took longer than linking them (prod, 27 December
   * 2026: 460 of 906 minutes).
   */
  async function proofsStretch(
    read: ReadContext,
    scope: WorkspaceScope,
    callId: string,
    limits: {
      readonly windowMs: number;
      readonly maxCalls: number;
      readonly reach: ReopenReach;
      readonly bound: RawCallBound | undefined;
    },
  ): Promise<PendingCall[]> {
    const { windowMs, maxCalls, reach, bound } = limits;
    const named = await findPendingCall(read.executor, {
      ...scope,
      callId,
      bound,
    });
    const [first] = named;
    if (first === undefined || maxCalls === 1) return named;
    const calls = await earliestStretch(
      read.executor,
      scope,
      {
        windowMs,
        maxCalls,
        maxEvents: newEventsPerRun,
        targetEvents: targetEventsPerRun,
      },
      readPage,
      bound,
    );
    // A call committed since, with an earlier receive time, is next in turn.
    if (calls[0]?.id !== first.id) return named;
    const settledBefore = new Date(first.received_at.getTime() - windowMs);
    return calls.slice(
      0,
      await countCrowded(read, scope, calls, {
        settledBefore,
        windowMs,
        reach,
      }),
    );
  }

  /**
   * A stretch a run can take: while a stretch's events, new, reopened or read
   * beside them, pass `eventsPerRun`, or the frames it would read pass `framesPerRun`, it
   * is read again at half its calls, down to one. One call still past either
   * is `past-budget`, before the worker runs. The calls a stretch leaves are
   * the next run's. Null when no call is pending.
   */
  async function fittingStretch(
    read: ReadContext,
    scope: WorkspaceScope,
    windowMs: number,
    reach: ReopenReach,
    attempt: ReadAttempt,
    bound: RawCallBound | undefined,
  ) {
    let maxCalls = attempt.maxCalls ?? crowdedCallsPerRun;
    for (;;) {
      /* eslint-disable no-await-in-loop -- each attempt reads a shorter stretch */
      const segment =
        attempt.kind === 'whole'
          ? await earliestStretch(
              read.executor,
              scope,
              {
                windowMs,
                maxCalls,
                maxEvents: newEventsPerRun,
                targetEvents: targetEventsPerRun,
              },
              readPage,
              bound,
            )
          : await proofsStretch(read, scope, attempt.callId, {
              windowMs,
              maxCalls,
              reach,
              bound,
            });
      const [first, ...rest] = segment;
      if (first === undefined) return null;
      const calls = [first, ...rest] as const;
      const stretch = await readStretch(
        read,
        scope,
        calls,
        windowMs,
        reach,
        attempt.kind === 'proofs-only',
      );
      /* eslint-enable no-await-in-loop */
      if (stretch.kind === 'fits' && stretch.chosen.frames <= framesPerRun)
        return { ...stretch, calls } as const;
      if (stretch.callIds.length <= 1)
        return stretch.kind === 'fits'
          ? ({
              kind: 'past-budget',
              callIds: stretch.callIds,
              detail: tooManyFramesDetail(stretch, framesPerRun),
            } as const)
          : stretch;
      maxCalls = Math.ceil(stretch.callIds.length / 2);
    }
  }

  async function finishRead(
    read: ReadContext,
    scope: WorkspaceScope,
    stretch: Extract<Awaited<ReturnType<typeof readStretch>>, { kind: 'fits' }>,
    since: Date,
    proofsOnly: boolean,
  ) {
    const { raw, parts } = read;
    const telemetry = await readTelemetry(
      scope,
      [...stretch.newEvents, ...stretch.memberEvents],
      stretch.memberEvents,
      stretch.selected,
      telemetryLimits,
      stretch.settledBefore,
      raw,
    );
    if (parts !== undefined) {
      parts.span_counts = [
        parts.span_counts ?? [],
        [...telemetry.traceSpanCounts],
      ];
      parts.spans = telemetry.spans;
      parts.log_summaries = telemetry.logs;
    }
    const memberDeferred = stretch.memberEvents.some(
      (event) =>
        event.span !== null &&
        telemetry.deferredTraceIds.has(event.span.traceId),
    );
    // Calls linked together share one budget of spans that each would have to
    // itself. A step linked without its spans is split from the steps they
    // join it to, for good, so none of them may wait for a later run.
    const crowdDeferred =
      proofsOnly &&
      stretch.callIds.length > 1 &&
      (stretch.selected.leftWork || telemetry.deferredTraceIds.size > 0);
    if (memberDeferred || crowdDeferred)
      return {
        kind: 'past-budget',
        callIds: stretch.callIds,
        detail: tooManySpansDetail(stretch, telemetryLimits.perRun),
      } as const;
    const { batchIds } = stretch.chosen;
    const frames =
      batchIds.length === 0
        ? []
        : await readAll(
            (after) =>
              raw.framesOfBatches(scope, { batchIds, after, limit: readPage }),
            (row) => row.batch_id,
            readPage,
          );
    const recentEvents = await raw.eventCountsBySurfaceSince(scope, since);
    if (parts !== undefined) {
      parts.frames = frames;
      parts.coverage_counts = recentEvents;
    }
    return {
      kind: 'read',
      frames,
      telemetry: {
        ...telemetry,
        // Nothing of a dropped request is left for a later run.
        completedWork: [...telemetry.completedWork, ...stretch.droppedWork],
      },
      recentEvents,
    } as const;
  }

  async function updateWindowLimit(
    action: 'save' | 'update' | 'clear',
    work: () => Promise<void>,
  ): Promise<void> {
    try {
      await withDatabaseErrorTranslation(work);
    } catch (error: unknown) {
      reportFailure(
        new JourneyLinkingWindowLimitError(
          `Failed to ${action} the workspace's remembered journey linking window size`,
          { cause: error },
        ),
      );
    }
  }

  /**
   * What a refused whole attempt leaves later runs to start from, held for
   * three times as long as it took (`WINDOW_LIMIT_HOLD_FACTOR`). Of several
   * calls, half. Of one call the run's own counts refused, the floor: the
   * open journeys around it fill a run by themselves, and the calls beside it
   * meet the same ones, so starting from the normal size would halve down to
   * one call again each time. Of one call the linker refused, nothing: the
   * size its halving left behind, down at the floor, speaks of that call and
   * not of how many a run can take.
   */
  async function rememberRefusal(
    scope: WorkspaceScope,
    next: LinkAttempt,
    refusedBy: 'counts' | 'linker',
    startedAt: Date,
  ): Promise<void> {
    if (next.kind !== 'whole' && refusedBy === 'linker')
      return updateWindowLimit('clear', () =>
        deleteWindowLimit(db, {
          ...scope,
          expectedMaxCalls: WINDOW_LIMIT_FLOOR,
        }),
      );
    const maxCalls = Math.max(
      next.kind === 'whole' ? next.maxCalls : 1,
      WINDOW_LIMIT_FLOOR,
    );
    if (maxCalls >= maxCallsPerRun) return;
    const refusedAt = now().getTime();
    const holdUntil = new Date(
      refusedAt +
        WINDOW_LIMIT_HOLD_FACTOR * Math.max(0, refusedAt - startedAt.getTime()),
    );
    await updateWindowLimit('save', () =>
      saveWindowLimit(db, { ...scope, maxCalls, holdUntil }),
    );
  }

  type SavedWindowLimit = NonNullable<
    Awaited<ReturnType<typeof findWindowLimit>>
  >;

  async function resolveAttempt(
    tx: Executor,
    scope: WorkspaceScope,
    attempt: ReadAttempt | undefined,
  ): Promise<{
    readonly resolvedAttempt: ReadAttempt;
    readonly savedLimit: SavedWindowLimit | null;
  }> {
    if (attempt?.kind === 'proofs-only')
      return { resolvedAttempt: attempt, savedLimit: null };
    const savedLimit = await findWindowLimit(tx, scope);
    const maxCalls = Math.min(
      attempt?.maxCalls ?? maxCallsPerRun,
      savedLimit?.maxCalls ?? maxCallsPerRun,
    );
    return {
      resolvedAttempt: { kind: 'whole', maxCalls },
      savedLimit,
    };
  }

  /**
   * Moves the remembered size on after a stored run: a proofs-only one read
   * none (`resolveAttempt`) and leaves it. A whole run that held no
   * event, as where every step was a dropped crawler's, shows nothing of how
   * many calls a link can take, so it leaves the size as it was. One that held
   * any counts all its calls: which call brought a dropped step is not known,
   * and a site crawled all day would never leave a small size otherwise.
   */
  async function advanceWindowLimitAfterLink(
    scope: WorkspaceScope,
    savedLimit: SavedWindowLimit | null,
    linked: { readonly calls: number; readonly events: number },
  ): Promise<void> {
    if (savedLimit === null) return;
    const effectiveSaved = Math.min(savedLimit.maxCalls, maxCallsPerRun);
    if (linked.events === 0 || linked.calls < effectiveSaved) return;
    if (now().getTime() < savedLimit.holdUntil.getTime()) return;
    const doubled = effectiveSaved * 2;
    if (doubled >= maxCallsPerRun)
      await updateWindowLimit('clear', () =>
        deleteWindowLimit(db, {
          ...scope,
          expectedMaxCalls: savedLimit.maxCalls,
        }),
      );
    else
      await updateWindowLimit('update', () =>
        raiseWindowLimit(db, {
          ...scope,
          expectedMaxCalls: savedLimit.maxCalls,
          nextMaxCalls: doubled,
        }),
      );
  }

  async function readSnapshot(
    tx: Executor,
    scope: WorkspaceScope,
    linking: LinkingSettings,
    startedAt: Date,
    attempt: ReadAttempt | undefined,
    phases: PhaseClock,
  ) {
    const { windowMinutes, streamLayer, mode, queueEnteredAt } = linking;
    const windowMs = windowMinutes * MINUTE_MS;
    const checkCalls = readsClickHouse(mode);
    const parts: LinkingInputs | undefined = mode === 'dual' ? {} : undefined;
    const bound =
      mode === 'postgres' ? null : await newestRawCall(tx, scope, checkCalls);
    const pgSnapshot = mode === 'dual' ? await readPgSnapshot(tx) : null;
    const raw = rawStoreFor(mode, tx, {
      reader: rawReader,
      bound,
      sequential: true,
    });
    const latestRunId = await findLatestRunId(tx, scope);
    const { resolvedAttempt, savedLimit } = await resolveAttempt(
      tx,
      scope,
      attempt,
    );
    const read: ReadContext = {
      executor: tx,
      raw,
      phases,
      checkCalls,
      dropCrawlers: mode === 'clickhouse',
      ...(parts === undefined ? {} : { parts }),
    };
    const reach = engine.reach({ streamLayer });
    const stretch =
      checkCalls && bound === null
        ? null
        : await fittingStretch(
            read,
            scope,
            windowMs,
            reach,
            resolvedAttempt,
            checkCalls ? (bound ?? undefined) : undefined,
          );
    if (stretch === null)
      return {
        kind: resolvedAttempt.kind === 'whole' ? 'up-to-date' : 'call-gone',
      } as const;
    if (stretch.kind === 'past-budget')
      return { ...stretch, resolvedAttempt } as const;
    const since = new Date(startedAt.getTime() - windowMs);
    const finished = await finishRead(
      read,
      scope,
      stretch,
      since,
      resolvedAttempt.kind === 'proofs-only',
    );
    if (finished.kind === 'past-budget')
      return { ...finished, resolvedAttempt } as const;
    return {
      ...stretch,
      ...finished,
      resolvedAttempt,
      savedLimit,
      mode,
      bound,
      pgSnapshot,
      queueEnteredAt,
      coverageSince: since,
      windowMinutes,
      streamLayer,
      latestRunId,
      parts,
      liveSources: await countLiveSourcesBySurface(tx, scope),
    } as const;
  }

  /**
   * PostgreSQL uses a repeatable-read snapshot. ClickHouse pins its reads
   * to the newest stored call and rechecks the derived state under the run
   * lock, without holding a PostgreSQL connection during network I/O.
   */
  async function snapshot(
    scope: WorkspaceScope,
    startedAt: Date,
    attempt: ReadAttempt | undefined,
    phases: PhaseClock,
  ) {
    const linking = await findLiveWorkspaceLinking(db, scope);
    if (linking === null) return { kind: 'workspace-gone' } as const;
    if (readsClickHouse(linking.mode))
      return readSnapshot(db, scope, linking, startedAt, attempt, phases);
    return db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const current = await findLiveWorkspaceLinking(tx, scope);
        if (current === null) return { kind: 'workspace-gone' } as const;
        if (readsClickHouse(current.mode))
          throw new LinkingSupersededError(
            "The workspace's raw pipeline mode changed while this run began.",
          );
        return readSnapshot(tx, scope, current, startedAt, attempt, phases);
      });
  }

  async function compareSnapshot(
    scope: WorkspaceScope,
    attempt: ReadAttempt,
    read: Extract<Awaited<ReturnType<typeof snapshot>>, { kind: 'read' }>,
  ) {
    const {
      bound,
      pgSnapshot,
      parts: expected,
      coverageSince,
      queueEnteredAt,
    } = read;
    if (expected === undefined || bound === null || pgSnapshot === null)
      return undefined;
    const [firstCall] = read.calls;
    let earliestMs = Math.min(
      coverageSince.getTime(),
      firstCall.received_at.getTime(),
    );
    for (const event of read.memberEvents)
      earliestMs = Math.min(earliestMs, event.observedAt);
    for (const event of read.witnesses)
      earliestMs = Math.min(earliestMs, event.observedAt);
    for (const span of read.telemetry.spans)
      earliestMs = Math.min(earliestMs, span.receivedAt);
    for (const log of read.telemetry.logs)
      earliestMs = Math.min(earliestMs, log.latestReceivedAt);
    // Pre-entry days are verified during archive backfill, outside this wait.
    const from = new Date(
      Math.max(earliestMs, queueEnteredAt?.getTime() ?? earliestMs),
    );
    return compareLinkingInputs({
      db,
      scope,
      from,
      bound,
      pgSnapshot,
      expected,
      read: async () => {
        const parts: LinkingInputs = {};
        const raw = rawStoreFor('clickhouse_reads', db, {
          reader: rawReader,
          bound,
          sequential: true,
        });
        const context: ReadContext = {
          executor: db,
          raw,
          parts,
          // The comparison's reads are its own, not the run's phases.
          phases: phaseClock(),
          checkCalls: false,
          // The comparison runs in `dual`, which links crawler visits.
          dropCrawlers: false,
        };
        const windowMs = read.windowMinutes * MINUTE_MS;
        const stretch = await readStretch(
          context,
          scope,
          read.calls,
          windowMs,
          engine.reach({ streamLayer: read.streamLayer }),
          attempt.kind === 'proofs-only',
        );
        if (
          stretch.kind === 'past-budget' ||
          stretch.chosen.frames > framesPerRun
        )
          return { parts, finished: false };
        const result = await finishRead(
          context,
          scope,
          stretch,
          coverageSince,
          attempt.kind === 'proofs-only',
        );
        return { parts, finished: result.kind === 'read' };
      },
    });
  }

  /**
   * Stores a run that marks one call linked and joins nothing, so the calls
   * behind it can be linked, and reports what it lost. It names its call, so
   * it can never skip one that was not refused; a call some other run linked
   * meanwhile leaves nothing to do. The report follows the commit: a step
   * that is repeated finds the call no longer pending and reports nothing.
   */
  async function skipCall(
    scope: WorkspaceScope,
    attempt: Extract<LinkAttempt, { readonly kind: 'skip' }>,
    startedAt: Date,
    started: number,
  ): Promise<LinkOutcome> {
    // The events coverage counts are read before the write transaction, so
    // no long read runs while it holds the run lock. The
    // window is read again under the lock below; a window changed in between
    // would leave the counts over another window than the run records, so
    // the retry counts again.
    const before = await findLiveWorkspaceLinking(db, scope);
    if (before === null) return { kind: 'workspace-gone' };
    const bound = readsClickHouse(before.mode)
      ? await newestRawCall(db, scope, true)
      : null;
    const recentEvents = await rawStoreFor(before.mode, db, {
      reader: rawReader,
      bound,
      sequential: true,
    }).eventCountsBySurfaceSince(
      scope,
      new Date(startedAt.getTime() - before.windowMinutes * MINUTE_MS),
    );
    const writing = performance.now();
    const stored = await db.transaction().execute(async (tx) => {
      await lockRunWrites(tx, scope);
      if (!(await accessContext.shareLiveWorkspace(tx, scope)))
        return { kind: 'workspace-gone' } as const;
      const linking = await findLiveWorkspaceLinking(tx, scope);
      if (linking === null) return { kind: 'workspace-gone' } as const;
      const { windowMinutes } = linking;
      if (
        windowMinutes !== before.windowMinutes ||
        linking.mode !== before.mode
      )
        throw new LinkingSupersededError(
          "The workspace's linking window or raw pipeline mode changed while this run counted its events.",
        );
      const [call] = await findPendingCall(tx, {
        ...scope,
        callId: attempt.callId,
      });
      if (call === undefined) return { kind: 'call-gone' } as const;
      const windowMs = windowMinutes * MINUTE_MS;
      const quality = engine.emptyQuality(scope.workspaceId);
      const run = await insertRun(tx, {
        ...scope,
        startedAt,
        finishedAt: now(),
        windowMinutes,
        settledBefore: new Date(call.received_at.getTime() - windowMs),
        events: 0,
        newEvents: 0,
        reopenedJourneys: 0,
        journeys: 0,
        config: engine.config,
        model: null,
        commitSha,
        inference: null,
        quality,
        telemetry: { schemaVersion: 1, logs: [], diagnostics: [] },
        refusal: attempt.refusal,
      });
      await markCallsLinked(tx, {
        ...scope,
        callIds: [call.id],
        runId: run.id,
      });
      const work = await findPendingTelemetryWork(tx, scope, [call.id]);
      await markTelemetryWorkLinked(tx, scope, work, run.id);
      await insertCoverage(
        tx,
        coverageOf(
          await countLiveSourcesBySurface(tx, scope),
          new Map<JourneySurface, number>(
            recentEvents.map((row) => [row.surface, Number(row.events)]),
          ),
        ).map((surface) => ({
          org_id: scope.orgId,
          workspace_id: scope.workspaceId,
          run_id: run.id,
          ...surface,
        })),
      );
      return {
        kind: 'skipped',
        runId: run.id,
        refusal: attempt.refusal,
        hasMoreCalls: await hasPendingCalls(tx, scope),
        accepted: call.pending_events,
        frameBatches: call.linked_run_id === null ? call.frame_batches : 0,
        telemetryRecords: work.reduce((sum, row) => sum + row.records, 0),
      } as const;
    });
    const timings = elapsed(started, writing);
    if (stored.kind !== 'skipped') return stored;
    reportFailure(
      new JourneyLinkRefusedError(
        `Linking skipped a call, so its ${counted(stored.accepted, 'event', 'events')}, ${counted(stored.frameBatches, 'frame batch', 'frame batches')} and ${counted(stored.telemetryRecords, 'telemetry record', 'telemetry records')} join no journey: the linker refused it (${attempt.refusal}): ${attempt.detail}`,
      ),
    );
    return {
      kind: 'skipped',
      runId: stored.runId,
      refusal: stored.refusal,
      hasMoreCalls: stored.hasMoreCalls,
      ...timings,
    };
  }

  return {
    async link(scope, attempt) {
      const startedAt = now();
      const started = performance.now();
      if (attempt?.kind === 'skip')
        return skipCall(scope, attempt, startedAt, started);
      const phases = phaseClock();
      const read = await snapshot(scope, startedAt, attempt, phases);
      const fallBack = async (
        resolved: ReadAttempt,
        refused: {
          readonly by: 'counts' | 'linker';
          readonly callIds: readonly string[];
          readonly refusal: LinkRefusal;
          readonly detail: string;
        },
      ) => {
        const { by, callIds, refusal, detail } = refused;
        const next = nextAttempt(resolved, callIds, refusal, detail);
        if (resolved.kind === 'whole')
          await rememberRefusal(scope, next, by, startedAt);
        return {
          kind: 'fall-back',
          next,
          refusal,
          detail,
          ...(resolved.kind === 'whole' ? { maxCalls: resolved.maxCalls } : {}),
          ...phasesOf(phases),
        } as const;
      };
      if (read.kind === 'past-budget')
        return fallBack(read.resolvedAttempt, {
          by: 'counts',
          callIds: read.callIds,
          refusal: 'too-large',
          detail: read.detail,
        });
      if (read.kind !== 'read') return read;

      const previous = new Map<string, Placement>(
        read.members.map((row) => [
          row.event_id,
          { journeyId: row.journey_id, state: row.state },
        ]),
      );
      const baseEvents: LinkageEvent[] = [
        ...read.newEvents,
        ...read.memberEvents,
      ];
      const hasTelemetry =
        read.telemetry.spans.length > 0 ||
        read.telemetry.logs.length > 0 ||
        read.telemetry.oversizedTraceIds.size > 0 ||
        read.telemetry.deferredTraceIds.size > 0;
      const projection = hasTelemetry
        ? projectTelemetry({
            events: baseEvents,
            ...read.telemetry,
          })
        : {
            schemaVersion: 1 as const,
            events: baseEvents,
            logs: [],
            diagnostics: [],
          };
      const events = projection.events;
      const baseById = new Map(baseEvents.map((event) => [event.id, event]));
      const baseEventOf = (eventId: string) => {
        const base = baseById.get(eventId);
        if (base === undefined)
          throw new InvariantViolationError(
            'A linked journey names no base event.',
          );
        return base;
      };
      // Outside any transaction, and on a thread of its own: linking, and
      // reading who drove each page view from its frames, which takes as
      // long as the window needs. Meanwhile, the reopened journeys as
      // stored, which the write compares what it links against: any change
      // after this read is caught under the run lock, by a run stored since
      // (`findLatestRunId`) or by a row's version (`findStaleJourneys`).
      // The read is translated here: when both fail, its error travels inside
      // the joint failure, where the job's own translation does not look.
      const [outcome, reopened] = await linkBesideRead(
        timed(phases, 'linkWorkerMs', () =>
          engine.link({
            tenant: scope.workspaceId,
            events,
            witnesses: read.witnesses,
            layer:
              read.resolvedAttempt.kind === 'whole' ? 'inference' : 'proofs',
            streamLayer: read.streamLayer,
            frames: read.frames.map((batch) => ({
              page: batch.page_event_id,
              frames: batch.frames,
            })),
          }),
        ),
        timed(phases, 'readSnapshotsMs', () =>
          withDatabaseErrorTranslation(() =>
            readJourneySnapshots(db, scope, read.openJourneyIds, readPage),
          ),
        ),
      );
      if (outcome.kind === 'refused')
        return fallBack(read.resolvedAttempt, {
          by: 'linker',
          callIds: read.callIds,
          refusal: outcome.refusal,
          detail: outcome.detail,
        });
      const { linkage } = outcome;
      const drivers = new Map<string, StepDriver>(
        outcome.drivers.map((read) => [
          read.eventId,
          { kind: read.driver, rule: read.rule, p: read.p },
        ]),
      );
      const { journeys, placements } = journeysOf(linkage, events, drivers);
      const eventById = new Map(events.map((event) => [event.id, event]));
      const behaviours = new Map(
        outcome.behaviours.map((read) => [read.journeyId, read]),
      );
      const projections = telemetryByJourney(
        projection,
        baseEvents,
        placements,
      );
      // Before the transaction: each journey's rows, all but the run's id.
      const journeyRows = journeys.map((journey) => {
        const telemetry = projections.get(journey.id);
        if (telemetry === undefined)
          throw new InvariantViolationError(
            'A linked journey has no telemetry projection.',
          );
        const read = behaviours.get(journey.id);
        const summary = summaryOf(journey.detail, eventById, read, engine);
        // From the events capture stored, before telemetry projection moved
        // any of their receive times.
        const memberFacts = noMemberFacts();
        for (const member of journey.detail.journey.events)
          addMember(memberFacts, baseEventOf(member.eventId));
        const rawFacts = rawFactsOf(
          baseEventOf(summary.entryEventId),
          memberFacts,
        );
        if (rawFacts === null)
          throw new InvariantViolationError('A linked journey holds no event.');
        const { actor } = summary.identity;
        const behaviour = storedBehaviourOf(
          summary.read,
          actor,
          summary.proven,
        );
        const detail = {
          ...journey.detail,
          behaviour,
          identity: storedIdentityOf(summary.identity),
          ...(hasTelemetry ? { telemetry } : {}),
        };
        return {
          org_id: scope.orgId,
          workspace_id: scope.workspaceId,
          id: journey.id,
          anchor_event_id: journey.anchorEventId,
          anchor_basis: journey.anchorBasis,
          entry_event_id: summary.entryEventId,
          actor_kind: actor.kind,
          actor_name: actor.name,
          actor_basis: actor.basis,
          actor_signed_in: actor.signedIn,
          // The harness the journey's page shows: the two read one result.
          actor_harness: listHarnessOf(summary.identity),
          actor_model: summary.identity.model?.name ?? null,
          events: journey.events,
          proven: journey.proven,
          inferred: journey.inferred,
          ambiguous: journey.ambiguous,
          start_ms: journey.startMs,
          end_ms: journey.endMs,
          last_received_at: journey.lastReceivedAt,
          surfaces: [...journey.surfaces],
          detail: JSON.stringify(detail),
          diagnostic_only: rawFacts.diagnosticOnly,
          first_received_at: rawFacts.firstReceivedAt,
        };
      });
      const keyRows = journeys.flatMap((journey) =>
        [
          ...new Set(
            journey.detail.journey.events.flatMap((member) =>
              joinKeysOf(baseEventOf(member.eventId)),
            ),
          ),
        ].map((key) => ({
          org_id: scope.orgId,
          workspace_id: scope.workspaceId,
          journey_id: journey.id,
          key_sha256: joinKeySha256(key),
        })),
      );
      const memberRows = [...placements].map(([eventId, placement]) => ({
        org_id: scope.orgId,
        workspace_id: scope.workspaceId,
        event_id: eventId,
        journey_id: placement.journeyId,
        state: placement.state,
      }));
      // What the write deletes and inserts: only the reopened journeys this
      // run changed. Revisions still compare every placement before and after.
      const next = { journeyRows, keyRows, memberRows };
      const snapshots = journeySnapshotsOf(
        reopened.journeys,
        reopened.keys,
        read.members,
      );
      const diff = diffReopenedJourneys({
        reopenedJourneyIds: read.openJourneyIds,
        previous: snapshots,
        next,
      });
      const unchangedVersions = diff.unchangedJourneyIds.map((id) => {
        const snapshot = snapshots.get(id);
        if (snapshot === undefined)
          throw new InvariantViolationError(
            'A journey left as stored was never read.',
          );
        return { id, version: snapshot.version };
      });
      const revisions = revisionsOf(previous, placements);
      const coverage = coverageOf(
        read.liveSources,
        new Map<JourneySurface, number>(
          read.recentEvents.map((row) => [row.surface, Number(row.events)]),
        ),
      );

      const { comparison, failure } =
        (await compareSnapshot(scope, read.resolvedAttempt, read)) ?? {};
      const writing = performance.now();
      const stored = await db.transaction().execute(async (tx) => {
        // The run's own lock first, so two writes never interleave and one
        // waiting on the other holds no row lock meanwhile.
        await lockRunWrites(tx, scope);
        // Shared, as the collector takes it: its calls keep landing while a
        // run writes, and a deletion or a status change waits for the commit.
        if (!(await accessContext.shareLiveWorkspace(tx, scope)))
          return { kind: 'workspace-gone' } as const;
        if ((await findLatestRunId(tx, scope)) !== read.latestRunId)
          throw new LinkingSupersededError(
            "Another run stored this workspace's journeys while this one was linking them.",
          );
        const current = await findLiveWorkspaceLinking(tx, scope);
        if (current === null) return { kind: 'workspace-gone' } as const;
        if (
          current.mode !== read.mode ||
          (readsClickHouse(read.mode) &&
            (current.windowMinutes !== read.windowMinutes ||
              current.streamLayer !== read.streamLayer))
        )
          throw new LinkingSupersededError(
            "The workspace's linking settings changed while this run was reading.",
          );
        const run = await insertRun(tx, {
          ...scope,
          startedAt,
          finishedAt: now(),
          windowMinutes: read.windowMinutes,
          settledBefore: read.settledBefore,
          events: events.length,
          newEvents: read.newEvents.length,
          reopenedJourneys: read.openJourneyIds.length,
          journeys: journeys.length,
          config: linkage.run.config,
          model: linkage.inference?.model ?? null,
          commitSha,
          inference: linkage.inference,
          quality: linkage.quality,
          telemetry: {
            schemaVersion: projection.schemaVersion,
            logs: projection.logs,
            diagnostics: projection.diagnostics,
            ...(readsClickHouse(read.mode)
              ? { duplicates_dropped: read.duplicatesDropped }
              : {}),
            ...(read.mode === 'clickhouse'
              ? {
                  crawler_events: read.crawlerEvents,
                  crawler_server_events: read.crawlerServerEvents,
                }
              : {}),
            ...(comparison === undefined
              ? {}
              : { raw_input_comparison: comparison }),
          },
          refusal: null,
        });
        if (comparison?.outcome === 'differed')
          await recordLinkingInputDifference(tx, scope, {
            runId: run.id,
            startedAt,
            checkedAt: now(),
            difference: comparison,
          });
        await markCallsLinked(tx, {
          ...scope,
          callIds: read.callIds,
          runId: run.id,
        });
        await markTelemetryWorkLinked(
          tx,
          scope,
          read.telemetry.completedWork,
          run.id,
        );
        // A journey an operator's relabel or read removal changed since it
        // was read is replaced, as a full write would have replaced it.
        const writes = replacingStale(
          diff,
          new Set(await findStaleJourneys(tx, scope, unchangedVersions)),
          { reopenedJourneyIds: read.openJourneyIds, next },
        );
        if (writes.deleteJourneyIds.length > 0)
          await deleteJourneys(tx, {
            ...scope,
            journeyIds: writes.deleteJourneyIds,
          });
        await insertJourneys(
          tx,
          writes.insertJourneyRows.map((row) => ({ ...row, run_id: run.id })),
        );
        await insertJourneyKeys(tx, writes.insertKeyRows);
        await insertMembers(tx, writes.insertMemberRows);
        await insertCoverage(
          tx,
          coverage.map((surface) => ({
            org_id: scope.orgId,
            workspace_id: scope.workspaceId,
            run_id: run.id,
            ...surface,
          })),
        );
        await insertRevisions(
          tx,
          revisions.map((revision) => ({
            org_id: scope.orgId,
            workspace_id: scope.workspaceId,
            run_id: run.id,
            kind: revision.kind,
            journey_id: revision.journeyId,
            related_journey_ids: [...revision.relatedJourneyIds],
            events: revision.events,
          })),
        );
        return {
          kind: 'linked',
          runId: run.id,
          calls: read.callIds.length,
          events: events.length,
          newEvents: read.newEvents.length,
          journeys: journeys.length,
          unchangedJourneys: writes.unchangedJourneyIds.length,
          deletedJourneys: writes.deleteJourneyIds.length,
          insertedJourneys: writes.insertJourneyRows.length,
          hasMoreCalls: await hasPendingCalls(tx, scope),
          journeyStorageMode: current.journeyStorageMode,
        } as const;
      });
      const timings = elapsed(started, writing);
      if (stored.kind !== 'linked') return stored;
      const { journeyStorageMode, ...linked } = stored;
      await advanceWindowLimitAfterLink(scope, read.savedLimit, {
        calls: read.callIds.length,
        events: baseEvents.length,
      });
      if (comparison !== undefined)
        deps.observeRawInputComparison?.(comparison, linked.runId, failure);
      if (
        deps.settledFlush !== undefined &&
        journeyStorageMode !== 'postgres'
      ) {
        const { settledFlush } = deps;
        const context = {
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          runId: linked.runId,
        };
        await flushSettledJourneysAfterCommit({
          db,
          writer: settledFlush.writer,
          queueBacklog: settledFlush.queueBacklog,
          ...(settledFlush.pruneReader === undefined
            ? {}
            : { prune: { reader: settledFlush.pruneReader } }),
          scope,
          run: {
            id: linked.runId,
            startedAt,
            settledBefore: read.settledBefore,
          },
          now,
          accessContext,
          onOutcome: (result) =>
            settledFlush.onOutcome?.({ ...context, result }),
          onDeferred: (err) => {
            settledFlush.onDeferred({ ...context, err });
          },
          onFailed: (err) => {
            settledFlush.onFailed({ ...context, err });
          },
        });
      }
      return {
        ...linked,
        ...(read.resolvedAttempt.kind === 'whole'
          ? { maxCalls: read.resolvedAttempt.maxCalls }
          : {}),
        ...timings,
        ...phasesOf(phases),
      };
    },

    async hasCallsToLink(scope) {
      return (
        (await findLiveWorkspaceLinking(db, scope)) !== null &&
        (await hasPendingCalls(db, scope))
      );
    },

    async pendingWorkspaces(page) {
      return findWorkspacesWithPendingCalls(db, page);
    },

    async workspacesStalledSince(scopes, since) {
      const key = (scope: WorkspaceScope) =>
        `${scope.orgId}:${scope.workspaceId}`;
      const linked = new Set(
        (await findWorkspacesLinkedSince(db, scopes, since)).map(key),
      );
      const stalled: WorkspaceScope[] = [];
      // Only those with no run since reach these reads, each stopping at
      // its first row, one workspace after another.
      for (const scope of scopes.filter((each) => !linked.has(key(each)))) {
        /* eslint-disable no-await-in-loop -- one workspace's bounded reads at a time */
        const linking = await findLiveWorkspaceLinking(db, scope);
        if (
          linking !== null &&
          (await hasWorkReceivedBy(db, scope, {
            receivedBy: since,
            storedOnly: readsClickHouse(linking.mode),
          }))
        )
          stalled.push(scope);
        /* eslint-enable no-await-in-loop */
      }
      return stalled;
    },
  };
}
