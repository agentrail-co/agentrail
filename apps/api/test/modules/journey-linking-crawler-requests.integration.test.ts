import { sql, type DatabaseRuntime } from '@agentrail/db';
import { ingestEventSchema, type IngestEvent } from '@agentrail/capture-schema';
import { describe, expect, it } from 'vitest';

import { createJourneyLinkingEngine } from '../../src/adapters/journey-linking/journey-linker-engine.js';
import { pipelineModeCaptureRouting } from '../../src/adapters/raw-store/capture-routing.js';
import { createPostgresRawStore } from '../../src/adapters/raw-store/postgres.js';
import { createJourneyIngestService } from '../../src/modules/journey-ingest/ingest-service.js';
import { insertSource } from '../../src/modules/journey-ingest/repository.js';
import type {
  TelemetryLog,
  TelemetrySpan,
} from '../../src/modules/journey-ingest/otlp-schema.js';
import { storedSecret } from '../../src/modules/journey-ingest/service.js';
import {
  createJourneyLinkingService,
  type LinkAttempt,
} from '../../src/modules/journey-linking/service.js';
import {
  withDatabaseHooks,
  type DatabaseHooks,
} from '../../src/ports/database-hooks.js';
import type { LinkingEngine } from '../../src/ports/linking-engine.js';
import type { RawEventStore } from '../../src/ports/raw-event-store.js';
import type { RawPipelineMode } from '../../src/ports/raw-pipeline.js';
import {
  insertActiveOrganizationGraph,
  workspaceBuilder,
} from '../support/auth-tenancy-builders.js';
import { withApiDatabaseTestFixture } from '../support/database.js';
import { pairedEvent } from '../support/journey-paired-fixture.js';
import {
  addRawModeColumns,
  rawModeStorage as storage,
} from '../support/raw-mode-storage.js';

const NOW = new Date('2026-09-22T12:00:00.000Z');
const TEN_MINUTES = 10 * 60_000;
const CRAWLER = 'facebookexternalhit/1.1';

const crawled = '1'.repeat(32);
const signedIn = '2'.repeat(32);
const linkedAtTheEdge = '3'.repeat(32);
const proxied = '4'.repeat(32);
const signingUp = '5'.repeat(32);
const callingTool = '6'.repeat(32);
const user = { kind: 'user', id: 'user-1', actingUserId: null } as const;

/** An app server's step inside a request something else received first. */
function appStep(
  id: string,
  traceId: string,
  userAgent: string,
  extra: Partial<IngestEvent> = {},
): IngestEvent {
  const base = pairedEvent(id, 0);
  // `strip` takes off what the collector fills in.
  return ingestEventSchema.strip().parse({
    ...base,
    start: NOW.getTime() - 60_000,
    end: NOW.getTime() - 59_980,
    actor: { ...base.actor, userAgent },
    span: {
      traceId,
      spanId: Buffer.from(id).toString('hex').padEnd(16, '0').slice(0, 16),
      parentSpanId: 'f'.repeat(16),
      kind: 'server',
      publicEntry: false,
      subtreeSpanIds: [],
      links: [],
    },
    ...extra,
  });
}

const edge = appStep('edge', linkedAtTheEdge, 'curl/8.7.1');
const EVENTS: readonly IngestEvent[] = [
  appStep('visit', crawled, CRAWLER),
  appStep('helper', crawled, 'node'),
  appStep('page', crawled, CRAWLER, { surface: 'browser' }),
  appStep('signed-in', signedIn, CRAWLER, { principal: user }),
  appStep('its-helper', signedIn, 'node'),
  appStep('sign-up', signingUp, 'node', { surface: 'auth', principal: user }),
  appStep('helps-sign-up', signingUp, 'node'),
  appStep('tool-call', callingTool, 'node', { surface: 'mcp' }),
  appStep('api-of-tool', callingTool, 'node'),
  { ...edge, surface: 'edge', span: { ...edge.span!, parentSpanId: null } },
  appStep('behind-edge', linkedAtTheEdge, 'curl/8.7.1'),
  appStep('behind-proxy', proxied, CRAWLER),
];

type Core = DatabaseRuntime;

const RESOURCE = {
  schemaVersion: 1,
  serviceName: 'api',
  serviceInstanceId: 'api-1',
  componentName: 'node',
  componentVersion: 'test',
  hashKeyId: '0123456789abcdef',
  surfaces: ['http'],
} as const;

/** The span record a server SDK exports beside this step. */
function spanOf(step: IngestEvent): TelemetrySpan {
  const { traceId, spanId, parentSpanId } = step.span!;
  return {
    ...RESOURCE,
    traceId,
    spanId,
    parentSpanId,
    name: 'GET /work',
    kind: 2,
    start: NOW.getTime() - 60_000,
    end: NOW.getTime() - 59_980,
    scopeName: null,
    links: [],
    entryEventId: step.id,
    errorType: null,
    status: 0,
  };
}

/** A log line written outside any request. */
const LOG: TelemetryLog = {
  ...RESOURCE,
  recordId: 'startup',
  traceId: null,
  spanId: null,
  timestamp: NOW.getTime() - 60_000,
  severityNumber: 9,
  severityText: null,
  eventName: null,
  errorType: null,
  body: null,
};

/** A step at the edge, in no trace: one of a crowd of them. */
function visitor(id: string, extra: Partial<IngestEvent> = {}): IngestEvent {
  return appStep(id, '0'.repeat(32), 'curl/8.7.1', {
    surface: 'edge',
    span: null,
    ...extra,
  });
}

/** The open linker, reopening every journey within a second of a new event. */
const near: LinkingEngine = {
  ...createJourneyLinkingEngine(),
  reach: () => ({
    journeys: (events) =>
      events
        .map(({ start }) => ({ fromMs: start - 1_000, toMs: start + 1_000 }))
        .sort((a, b) => a.fromMs - b.fromMs),
    witnesses: () => [],
  }),
};

/** What makes a crowd of `crowdIn`'s steps: a run holds fewer than they are. */
const IN_A_CROWD = { engine: near, eventsPerRun: 10 };
const after = (ms: number) => new Date(NOW.getTime() + ms);

const MIDDLE_SPAN = 'a'.repeat(16);
/** This step's span and two inside it, one in the other. */
function chainOf(step: IngestEvent): TelemetrySpan[] {
  const top = spanOf(step);
  const inside = { ...top, entryEventId: null };
  return [
    top,
    { ...inside, spanId: MIDDLE_SPAN, parentSpanId: top.spanId },
    { ...inside, spanId: 'b'.repeat(16), parentSpanId: MIDDLE_SPAN },
  ];
}

/** The store the runs ask: a crawler opened every trace here but the proxy's. */
function rawReaderOf(crawlerTraces: RawEventStore['crawlerTraces']) {
  return {
    query: () => Promise.reject(new Error('not used')),
    streamQuery: () => {
      throw new Error('not used');
    },
    openRawStore: (executor: Parameters<typeof createPostgresRawStore>[0]) => ({
      ...createPostgresRawStore(executor),
      crawlerTraces,
    }),
  };
}

/** A new organization's workspace. */
async function newWorkspace(core: Core, name: string) {
  const graph = await insertActiveOrganizationGraph(core.db, {
    userExternalAuthId: `crawler-requests-${name}`,
    orgExternalAuthId: `crawler-requests-${name}-org`,
  });
  return {
    scope: { orgId: graph.organization.id, workspaceId: graph.workspace.id },
    userId: graph.user.id,
  };
}

/** Another workspace of that one's organization. */
async function workspaceBeside(
  core: Core,
  one: Awaited<ReturnType<typeof newWorkspace>>,
) {
  const { orgId } = one.scope;
  const workspace = await workspaceBuilder({
    orgId,
    createdBy: one.userId,
  }).insert(core.db);
  return { ...one, scope: { orgId, workspaceId: workspace.id } };
}

/** A workspace in this mode, what it is sent, and what its runs do. */
async function workspaceIn(
  core: Core,
  mode: RawPipelineMode,
  name: string = mode,
  beside?: Awaited<ReturnType<typeof newWorkspace>>,
) {
  const inserted =
    beside === undefined
      ? await newWorkspace(core, name)
      : await workspaceBeside(core, beside);
  const { scope, userId } = inserted;
  const source = await insertSource(core.db, {
    ...scope,
    kind: 'edge',
    label: 'www edge',
    ...storedSecret('edge', `ajs_${name.padEnd(43, 'x')}`),
    createdBy: userId,
    now: NOW,
  });
  await sql`
    update workspaces set test_raw_mode = ${mode}
    where org_id = ${scope.orgId} and id = ${scope.workspaceId}
  `.execute(core.db);
  const clock = { now: NOW };
  const reportFailure = (error: Error) => {
    throw error;
  };
  const ingest = createJourneyIngestService({
    routing: pipelineModeCaptureRouting,
    observeAccepted: () => undefined,
    observeNotification: () => undefined,
    database: core.db,
    linkRequests: { eventsArrived: () => Promise.resolve() },
    reportFailure,
    now: () => clock.now,
  });
  const sender = { ...scope, sourceId: source.id, payloadCapture: false };
  const storeCalls = () =>
    sql`
      update journey_ingest_calls set test_stored_at = received_at
      where org_id = ${scope.orgId} and workspace_id = ${scope.workspaceId}
    `.execute(core.db);
  const asked: unknown[] = [];
  const crawlerTraces: RawEventStore['crawlerTraces'] = (askedScope, input) => {
    asked.push({ ...askedScope, ...input });
    return Promise.resolve(
      new Set(input.traceIds.filter((traceId) => traceId !== proxied)),
    );
  };
  return {
    inserted,
    scope,
    asked,
    /** Sends these events in one call, received then. */
    async send(events: readonly IngestEvent[], at = NOW) {
      clock.now = at;
      await ingest.ingest(
        { ...sender, kind: source.kind },
        {
          component: {
            name: 'agentrail-node',
            version: '0.1.0',
            surfaces: ['edge', 'http', 'browser', 'auth', 'mcp'],
            hashKeyId: '0123456789abcdef',
          },
          events: [...events],
        },
        0,
      );
      await storeCalls();
    },
    /** Sends these events as a server SDK does, beside its span and log records. */
    async sendOtlp(
      events: readonly IngestEvent[],
      spans: readonly TelemetrySpan[],
      at = NOW,
      logs: TelemetryLog[] = [],
    ) {
      clock.now = at;
      await ingest.ingestOtlp(
        { ...sender, kind: 'node' },
        {
          spans: [...spans],
          logs,
          events: events.map((event) => ({
            hashKeyId: '0123456789abcdef',
            event,
          })),
        },
      );
      await storeCalls();
    },
    link(
      attempt?: LinkAttempt,
      options: {
        readonly crawlerTraces?: RawEventStore['crawlerTraces'];
        readonly telemetrySpansPerRun?: number;
        readonly maxCallsPerRun?: number;
        readonly eventsPerRun?: number;
        readonly engine?: LinkingEngine;
      } = {},
    ) {
      return createJourneyLinkingService({
        engine: createJourneyLinkingEngine(),
        ...options,
        database: withDatabaseHooks(core, { storage } as DatabaseHooks).db,
        rawReader: rawReaderOf(options.crawlerTraces ?? crawlerTraces),
        reportFailure,
        now: () => NOW,
      }).link(scope, attempt);
    },
    /** The journey each linked event is in, by event id. */
    async linked() {
      const members = await core.db
        .selectFrom('linked_journey_members')
        .select(['event_id', 'journey_id'])
        .where('org_id', '=', scope.orgId)
        .where('workspace_id', '=', scope.workspaceId)
        .orderBy('event_id')
        .execute();
      return new Map(members.map((row) => [row.event_id, row.journey_id]));
    },
    async lastRun() {
      const run = await core.db
        .selectFrom('journey_linking_runs')
        .select('telemetry')
        .where('org_id', '=', scope.orgId)
        .where('workspace_id', '=', scope.workspaceId)
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirstOrThrow();
      return run.telemetry;
    },
    /** Remembers this window size, held no longer, as an earlier refusal leaves it. */
    async rememberSize(maxCalls: number) {
      await core.db
        .insertInto('journey_linking_window_limits')
        .values({
          org_id: scope.orgId,
          workspace_id: scope.workspaceId,
          max_calls: maxCalls,
          hold_until: new Date(NOW.getTime() - 1),
        })
        .execute();
    },
    async rememberedSize() {
      const row = await core.db
        .selectFrom('journey_linking_window_limits')
        .select('max_calls')
        .where('org_id', '=', scope.orgId)
        .where('workspace_id', '=', scope.workspaceId)
        .executeTakeFirst();
      return row?.max_calls ?? null;
    },
    /** The calls, and the traces of telemetry, no run has linked. */
    async pending() {
      const calls = await core.db
        .selectFrom('journey_ingest_calls')
        .select('id')
        .where('org_id', '=', scope.orgId)
        .where('workspace_id', '=', scope.workspaceId)
        .where('linked_run_id', 'is', null)
        .orderBy('id')
        .execute();
      const work = await core.db
        .selectFrom('journey_telemetry_work')
        .select('trace_id')
        .where('org_id', '=', scope.orgId)
        .where('workspace_id', '=', scope.workspaceId)
        .where('linked_run_id', 'is', null)
        .orderBy('trace_id')
        .execute();
      return {
        calls: calls.map((row) => row.id),
        traces: work.map((row) => row.trace_id),
      };
    },
  };
}

/** A workspace that linked twelve steps at one moment, after these spans. */
async function crowdIn(
  core: Core,
  name: string,
  spans: readonly TelemetrySpan[],
) {
  const workspace = await workspaceIn(core, 'postgres', name);
  await workspace.sendOtlp(
    Array.from({ length: 12 }, (_, at) => visitor(`crowd-${String(at)}`)),
    spans,
  );
  expect((await workspace.link()).kind).toBe('linked');
  type Options = Parameters<typeof workspace.link>[1];
  return {
    ...workspace,
    /** The run by proofs that follows a refused whole one. */
    async linkCrowd(options: Options) {
      const refused = await workspace.link(undefined, options);
      if (refused.kind !== 'fall-back') throw new Error('expected fall-back');
      expect(refused.next.kind).toBe('proofs-only');
      return workspace.link(refused.next, options);
    },
  };
}

async function withCore(test: (core: Core) => Promise<void>) {
  await withApiDatabaseTestFixture(async ({ runtime }) => {
    await addRawModeColumns(runtime.db);
    await test(runtime);
  });
}

describe("a crawler's request, once its edge step is dropped", () => {
  // Fails if someone links the app server's half of a crawler's visit again,
  // or drops with it a browser's step, a request with a sign-in or a tool
  // call on any surface, one whose edge step this run links (a stamp made by
  // an older rule), or one that only a proxy opened; reads the store without
  // its workspace; or stops counting the steps dropped this way.
  it("drops the app server's steps of that request and no other", async () => {
    await withCore(async (core) => {
      const workspace = await workspaceIn(core, 'clickhouse');
      await workspace.send(EVENTS);
      expect(await workspace.link()).toMatchObject({ kind: 'linked' });
      expect([...(await workspace.linked()).keys()]).toEqual([
        'api-of-tool',
        'behind-edge',
        'behind-proxy',
        'edge',
        'helps-sign-up',
        'its-helper',
        'page',
        'sign-up',
        'signed-in',
        'tool-call',
      ]);
      expect(workspace.asked).toEqual([
        {
          ...workspace.scope,
          traceIds: [proxied, crawled],
          receivedFrom: new Date(NOW.getTime() - TEN_MINUTES),
          receivedTo: new Date(NOW.getTime() + TEN_MINUTES),
        },
      ]);
      expect(await workspace.lastRun()).toMatchObject({
        crawler_events: 0,
        crawler_server_events: 2,
      });
    });
  });

  // Fails if someone drops a crawler's steps in a mode that links them.
  it('links every step in every other mode, and asks nothing', async () => {
    await withCore(async (core) => {
      for (const mode of ['postgres', 'dual', 'clickhouse_reads'] as const) {
        const workspace = await workspaceIn(core, mode);
        await workspace.send(EVENTS);
        expect(await workspace.link()).toMatchObject({ kind: 'linked' });
        expect([...(await workspace.linked()).keys()]).toEqual(
          EVENTS.map((event) => event.id).sort(),
        );
        expect(workspace.asked).toEqual([]);
        expect(await workspace.lastRun()).not.toHaveProperty(
          'crawler_server_events',
        );
      }
    });
  });

  // Fails if a run that finds a trace a crawler opened drops the rest of a
  // request an earlier run linked, since that step alone showed its caller:
  // or keeps a crawler's for a journey of another workspace, here one of the
  // same organization. The organization's own filter cannot be seen to work:
  // no two organizations share a workspace's id.
  it('keeps the rest of a request an open journey holds', async () => {
    await withCore(async (core) => {
      const workspace = await workspaceIn(core, 'clickhouse');
      const neighbour = await workspaceIn(
        core,
        'clickhouse',
        'neighbour',
        workspace.inserted,
      );
      expect(neighbour.scope.orgId).toBe(workspace.scope.orgId);
      await neighbour.send([
        appStep('theirs', crawled, 'node', { principal: user }),
      ]);
      await neighbour.link();
      await workspace.send([
        appStep('signed-in', signedIn, 'node', { principal: user }),
      ]);
      await workspace.link();
      expect(workspace.asked).toEqual([]);
      await workspace.send([
        appStep('its-helper', signedIn, 'node'),
        appStep('visit', crawled, CRAWLER),
      ]);
      expect(await workspace.link()).toMatchObject({
        kind: 'linked',
        newEvents: 1,
      });
      const journeys = await workspace.linked();
      expect([...journeys.keys()]).toEqual(['its-helper', 'signed-in']);
      expect(journeys.get('its-helper')).toBe(journeys.get('signed-in'));
    });
  });

  // Fails if the edge's half of a request, stored after a run linked the app
  // server's, takes the request's later telemetry with it: the journey would
  // lose those records for good, since their work is marked linked unread.
  it('reads the later telemetry of a request an open journey holds', async () => {
    await withCore(async (core) => {
      const workspace = await workspaceIn(core, 'clickhouse');
      const step = appStep('signed-in', signedIn, CRAWLER, { principal: user });
      await workspace.sendOtlp([step], [spanOf(step)]);
      await workspace.link();
      const half = appStep('late-edge', signedIn, CRAWLER, { surface: 'edge' });
      const query = {
        ...spanOf(appStep('its-query', signedIn, 'node')),
        parentSpanId: step.span!.spanId,
        entryEventId: null,
      };
      await workspace.send([
        { ...half, span: { ...half.span!, parentSpanId: null } },
        appStep('behind-proxy', proxied, 'node'),
      ]);
      await workspace.sendOtlp([], [query], NOW, [
        { ...LOG, traceId: signedIn, spanId: query.spanId },
      ]);
      expect(
        await workspace.link(undefined, { telemetrySpansPerRun: 0 }),
      ).toMatchObject({ kind: 'linked', newEvents: 1 });
      expect(await workspace.pending()).toEqual({
        calls: [],
        traces: [signedIn],
      });
      expect(await workspace.link()).toMatchObject({ kind: 'linked' });
      expect(await workspace.lastRun()).toMatchObject({
        logs: [{ eventId: 'signed-in', spanId: query.spanId }],
        diagnostics: [],
      });
      expect(await workspace.pending()).toEqual({ calls: [], traces: [] });
      expect([...(await workspace.linked()).keys()]).toEqual([
        'behind-proxy',
        'signed-in',
      ]);
    });
  });

  // Fails if a run marks a trace's telemetry linked while a step it keeps is
  // in that trace, though a browser's: the run reads the trace for that step,
  // and one with no room for it must leave it to the next.
  it("keeps the telemetry of a trace a browser's step is in", async () => {
    await withCore(async (core) => {
      const workspace = await workspaceIn(core, 'clickhouse');
      const visit = appStep('visit', crawled, CRAWLER);
      const page = appStep('page', crawled, CRAWLER, { surface: 'browser' });
      await workspace.sendOtlp([visit], [spanOf(visit)]);
      await workspace.send([page]);
      expect(
        await workspace.link(undefined, { telemetrySpansPerRun: 0 }),
      ).toMatchObject({ kind: 'linked', newEvents: 1 });
      expect([...(await workspace.linked()).keys()]).toEqual(['page']);
      expect(await workspace.pending()).toEqual({
        calls: [],
        traces: [crawled],
      });
      expect(await workspace.link()).toMatchObject({ kind: 'linked' });
      expect(await workspace.pending()).toEqual({ calls: [], traces: [] });
    });
  });

  // Fails if a dropped request's telemetry is looked up, counted or read
  // again: it would spend the run's budget, which one span is here, before
  // the signed-in request's; or stay pending, for every later run to read;
  // or leave a diagnostic, as the log outside any request does. Fails too if
  // a span that came without its step is no longer asked about, or a log
  // outside any trace is, whose empty trace every crawler's step without a
  // span has.
  it("reads none of a dropped request's telemetry, and leaves none pending", async () => {
    await withCore(async (core) => {
      const workspace = await workspaceIn(core, 'clickhouse');
      const visit = appStep('visit', crawled, CRAWLER);
      const kept = appStep('signed-in', signedIn, 'node', { principal: user });
      const notHereYet = appStep('next-call', linkedAtTheEdge, CRAWLER);
      await workspace.sendOtlp(
        [visit, kept],
        [visit, notHereYet, kept].map(spanOf),
        NOW,
        [LOG],
      );
      expect(
        await workspace.link(undefined, { telemetrySpansPerRun: 1 }),
      ).toMatchObject({ kind: 'linked', newEvents: 1 });
      expect(workspace.asked).toMatchObject([
        { traceIds: [crawled, linkedAtTheEdge] },
      ]);
      expect(await workspace.lastRun()).toMatchObject({
        crawler_server_events: 1,
        diagnostics: [{ traceId: '', reason: 'unmatched_logs', records: 1 }],
      });
      expect(await workspace.pending()).toEqual({ calls: [], traces: [] });
    });
  });

  // Fails if a crawler's own step at an app server with no edge before it
  // leaves its telemetry to be read, which the run has no step for; or takes
  // with it that of a step the run still links, which a run with no room for
  // it leaves to the next.
  it("drops the telemetry of a crawler's step at the app server too", async () => {
    await withCore(async (core) => {
      const workspace = await workspaceIn(core, 'clickhouse');
      const step = appStep('visit', proxied, CRAWLER);
      const visit = { ...step, span: { ...step.span!, parentSpanId: null } };
      await workspace.sendOtlp([visit], [spanOf(visit)]);
      expect(await workspace.link()).toMatchObject({ kind: 'linked' });
      expect(await workspace.lastRun()).toMatchObject({
        crawler_events: 1,
        diagnostics: [],
      });
      expect(await workspace.pending()).toEqual({ calls: [], traces: [] });
      const again = { ...visit, id: 'visits-again' };
      const helper = appStep('helper', proxied, 'node');
      await workspace.sendOtlp([again, helper], [spanOf(helper)]);
      expect(
        await workspace.link(undefined, { telemetrySpansPerRun: 0 }),
      ).toMatchObject({ kind: 'linked', newEvents: 1 });
      expect(await workspace.pending()).toMatchObject({ traces: [proxied] });
    });
  });

  // Fails if a run that linked nothing raises the size a refusal left, though
  // it shows nothing of how many calls a run can link: each such run would
  // double it until real calls meet a size nothing has linked. Fails too if a
  // crawler's call beside a real one keeps the size down, as it would for good
  // where a crawler is in every window.
  it("does not raise the remembered window size for a crawler's calls alone", async () => {
    await withCore(async (core) => {
      const workspace = await workspaceIn(core, 'clickhouse');
      await workspace.rememberSize(2);
      await workspace.send([appStep('visit', crawled, CRAWLER)]);
      await workspace.send([appStep('helper', crawled, 'node')]);
      expect(
        await workspace.link(undefined, { maxCallsPerRun: 8 }),
      ).toMatchObject({ kind: 'linked', maxCalls: 2, newEvents: 0 });
      expect(await workspace.pending()).toMatchObject({ calls: [] });
      expect(await workspace.rememberedSize()).toBe(2);
      await workspace.send([appStep('returns', crawled, CRAWLER)]);
      await workspace.send([appStep('behind-proxy', proxied, 'node')]);
      expect(
        await workspace.link(undefined, { maxCallsPerRun: 8 }),
      ).toMatchObject({ kind: 'linked', maxCalls: 2, newEvents: 1 });
      expect(await workspace.rememberedSize()).toBe(4);
    });
  });

  // Fails if a call that brought nothing but a crawler's request is refused
  // by a run on proofs alone as one that brought only frames, and so skipped
  // and reported as lost.
  it("links a call of nothing but a crawler's request on proofs alone", async () => {
    await withCore(async (core) => {
      const workspace = await workspaceIn(core, 'clickhouse');
      const visit = appStep('visit', crawled, CRAWLER);
      await workspace.sendOtlp([visit], [spanOf(visit)]);
      const [callId] = (await workspace.pending()).calls;
      expect(
        await workspace.link({ kind: 'proofs-only', callId: callId! }),
      ).toMatchObject({ kind: 'linked', newEvents: 0 });
      expect(await workspace.pending()).toEqual({ calls: [], traces: [] });
    });
  });

  // Fails if someone counts a crawler's step for its call, among the crowd it
  // lies in, because a later call decides that request: alone, the step is
  // dropped with the visit, and the rest of its call fits a whole link. Fails
  // too if someone stops linking calls together wherever crawlers are dropped.
  it("does not count a crawler's step that only a later call would keep", async () => {
    await withCore(async (core) => {
      const helper = appStep('helper', signingUp, 'node');
      const signUp = appStep('sign-up', signingUp, 'node', {
        surface: 'auth',
        principal: user,
      });
      const quiet = visitor('quiet', {
        start: NOW.getTime() - 30_000,
        end: NOW.getTime() - 29_980,
      });
      const callsInOneRun = async (
        name: string,
        behind: readonly (readonly IngestEvent[])[],
      ) => {
        const workspace = await workspaceIn(core, 'clickhouse', name);
        await workspace.send(
          Array.from({ length: 6 }, (_, at) => visitor(`crowd-${String(at)}`)),
        );
        expect((await workspace.link()).kind).toBe('linked');
        for (const [at, events] of [[visitor('first')], ...behind].entries())
          await workspace.send(events, new Date(NOW.getTime() + at + 1));
        const options = { engine: near, eventsPerRun: 6 };
        const refused = await workspace.link(undefined, options);
        if (refused.kind !== 'fall-back') throw new Error('expected fall-back');
        const linked = await workspace.link(refused.next, options);
        if (linked.kind !== 'linked') throw new Error('expected linked');
        return linked.calls;
      };

      expect(
        await callsInOneRun('decided-later', [[helper, quiet], [signUp]]),
      ).toBe(1);
      expect(
        await callsInOneRun('in-the-crowd', [[helper, visitor('second')]]),
      ).toBe(2);
    });
  });

  // Fails if calls linked together share the spans a run reads, which each has
  // to itself in a run of its own: a step whose trace had no room would be
  // split for good from the step its spans join it to, and spans that came
  // without their step would be left to a run that may guess.
  it("reads fewer of a crowd's calls again when their traces pass a run together", async () => {
    await withCore(async (core) => {
      const first = appStep('first', signedIn, 'node');
      const parent = appStep('parent', callingTool, 'node');
      const inside = appStep('child', callingTool, 'node');
      const child = {
        ...inside,
        span: { ...inside.span!, parentSpanId: MIDDLE_SPAN },
      };
      for (const [name, early, events, late] of [
        ['late-steps', chainOf(parent), [parent, child], []],
        ['late-spans', [], [visitor('second')], chainOf(parent)],
      ] as const) {
        const workspace = await crowdIn(core, name, early);
        const options = { ...IN_A_CROWD, telemetrySpansPerRun: 5 };
        await workspace.sendOtlp([first], chainOf(first), after(1));
        await workspace.sendOtlp(events, late, after(2));
        const together = await workspace.linkCrowd(options);
        expect(together).toMatchObject({
          kind: 'fall-back',
          next: { kind: 'proofs-only', maxCalls: 1 },
        });
        if (together.kind !== 'fall-back')
          throw new Error('expected fall-back');
        const alone = { kind: 'linked', calls: 1 };
        expect(await workspace.link(together.next, options)).toMatchObject(
          alone,
        );
        expect(await workspace.linkCrowd(options)).toMatchObject(alone);
        expect(await workspace.pending()).toEqual({ calls: [], traces: [] });
        const linked = await workspace.linked();
        expect(linked.get('child')).toBe(linked.get('parent'));
      }
    });
  });

  // Fails if one call whose own spans pass a run is refused for it: with no
  // smaller run to try, the call would be skipped, and its steps lost.
  it('links one call of a crowd whose spans pass a run, and leaves them pending', async () => {
    await withCore(async (core) => {
      const workspace = await crowdIn(core, 'one-call', []);
      const step = appStep('first', signedIn, 'node');
      await workspace.sendOtlp([step], chainOf(step), after(1));
      expect(
        await workspace.linkCrowd({ ...IN_A_CROWD, telemetrySpansPerRun: 2 }),
      ).toMatchObject({ kind: 'linked', calls: 1, newEvents: 1 });
      expect(await workspace.pending()).toEqual({
        calls: [],
        traces: [signedIn],
      });
    });
  });

  // Fails if someone looks for the edge halves near one of a run's calls and
  // not all of them: the first call's or the last's would be missed.
  it('looks for edge steps around every call of the run', async () => {
    await withCore(async (core) => {
      const workspace = await workspaceIn(core, 'clickhouse');
      const first = new Date(NOW.getTime() - TEN_MINUTES);
      const between = new Date(NOW.getTime() - TEN_MINUTES / 2);
      await workspace.send([appStep('visit', crawled, CRAWLER)], first);
      await workspace.send([appStep('helper', crawled, 'node')], between);
      await workspace.send([appStep('behind-proxy', proxied, CRAWLER)]);
      expect(await workspace.link()).toMatchObject({ newEvents: 1 });
      expect(workspace.asked).toMatchObject([
        {
          receivedFrom: new Date(first.getTime() - TEN_MINUTES),
          receivedTo: new Date(NOW.getTime() + TEN_MINUTES),
        },
      ]);
    });
  });

  // Fails if a run takes a store that could not answer for one that found no
  // crawler: it would link the visit, or mark its call read and lose it.
  it('fails the run, and leaves its calls pending, when the store does', async () => {
    await withCore(async (core) => {
      const workspace = await workspaceIn(core, 'clickhouse');
      await workspace.send(EVENTS);
      const before = await workspace.pending();
      expect(before.calls).toHaveLength(1);
      await expect(
        workspace.link(undefined, {
          crawlerTraces: () => Promise.reject(new Error('store is away')),
        }),
      ).rejects.toThrow('store is away');
      expect(await workspace.pending()).toEqual(before);
      expect(await workspace.linked()).toEqual(new Map());
      expect(await workspace.link()).toMatchObject({ kind: 'linked' });
    });
  });
});
