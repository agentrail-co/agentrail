import { sql, type DatabaseRuntime } from '@agentrail/db';
import type { IngestEvent } from '@agentrail/capture-schema';
import { describe, expect, it } from 'vitest';

import { createJourneyLinkingEngine } from '../../src/adapters/journey-linking/journey-linker-engine.js';
import { pipelineModeCaptureRouting } from '../../src/adapters/raw-store/capture-routing.js';
import { DatabaseQueryError } from '../../src/errors/database-error.js';
import { createJourneyIngestService } from '../../src/modules/journey-ingest/ingest-service.js';
import { insertSource } from '../../src/modules/journey-ingest/repository.js';
import { storedSecret } from '../../src/modules/journey-ingest/service.js';
import {
  JourneyLinkRefusedError,
  JourneyLinkingWindowLimitError,
  createJourneyLinkingService,
  type LinkAttempt,
} from '../../src/modules/journey-linking/service.js';
import type { LinkingEngine } from '../../src/ports/linking-engine.js';
import {
  insertActiveOrganizationGraph,
  workspaceBuilder,
} from '../support/auth-tenancy-builders.js';
import { withApiDatabaseTestFixture } from '../support/database.js';
import { baseEvent } from '../support/journey-paired-fixture.js';

const NOW = new Date('2026-09-22T12:00:00.000Z');
const SECOND = 1_000;
const MINUTE = 60_000;
const COMPONENT = {
  name: '@agentrail/edge',
  version: '0.1.0',
  surfaces: ['edge'],
  hashKeyId: '0123456789abcdef',
} as const;
const EVENT_TEMPLATE: IngestEvent = {
  schemaVersion: 1,
  id: '',
  surface: 'edge',
  kind: 'http.request',
  start: 0,
  end: 0,
  clock: 'edge',
  emittedBy: 'argus',
  resource: baseEvent.resource,
  span: null,
  session: null,
  http: baseEvent.http,
  actor: {
    egress: baseEvent.actor.egress,
    userAgent: baseEvent.actor.userAgent,
    client: null,
    clientVersion: null,
    protocol: null,
    accept: null,
    fetchMetadata: null,
    network: null,
    signature: null,
    verifiedBot: null,
    transport: null,
  },
  principal: null,
  registration: null,
  markers: baseEvent.markers,
  content: null,
  redactions: [],
};

interface WorkspaceOptions {
  readonly engine?: LinkingEngine;
  readonly maxCallsPerRun?: number;
  readonly eventsPerRun?: number;
  readonly reportFailure?: (error: Error) => void;
  readonly inOrg?: { readonly orgId: string; readonly userId: string };
}

/** A workspace with one edge source, its collector, and its linking service. */
async function workspace(
  runtime: DatabaseRuntime,
  name: string,
  clock: { now: Date },
  options?: WorkspaceOptions,
) {
  let scope: { orgId: string; workspaceId: string };
  let userId: string;
  if (options?.inOrg === undefined) {
    const graph = await insertActiveOrganizationGraph(runtime.db, {
      userExternalAuthId: `external-window-limit-${name}`,
      orgExternalAuthId: `external-window-limit-${name}-org`,
    });
    scope = { orgId: graph.organization.id, workspaceId: graph.workspace.id };
    userId = graph.user.id;
  } else {
    const ws = await workspaceBuilder({
      orgId: options.inOrg.orgId,
      createdBy: options.inOrg.userId,
      name,
    }).insert(runtime.db);
    scope = { orgId: options.inOrg.orgId, workspaceId: ws.id };
    userId = options.inOrg.userId;
  }
  const row = await insertSource(runtime.db, {
    ...scope,
    kind: 'edge',
    label: 'www edge',
    ...storedSecret('edge', `ajs_${name.padEnd(43, 'x')}`),
    createdBy: userId,
    now: clock.now,
  });
  const source = {
    ...scope,
    sourceId: row.id,
    kind: row.kind,
    payloadCapture: false,
  };
  const throwError = (error: Error) => {
    throw error;
  };
  const ingest = createJourneyIngestService({
    routing: pipelineModeCaptureRouting,
    observeAccepted: () => undefined,
    observeNotification: () => undefined,
    database: runtime.db,
    linkRequests: { eventsArrived: () => Promise.resolve() },
    reportFailure: throwError,
    now: () => clock.now,
  });
  const linkingWith = (limits: { readonly eventsPerRun?: number }) =>
    createJourneyLinkingService({
      reportFailure: options?.reportFailure ?? throwError,
      database: runtime.db,
      engine: options?.engine ?? createJourneyLinkingEngine(),
      ...(options?.maxCallsPerRun === undefined
        ? {}
        : { maxCallsPerRun: options.maxCallsPerRun }),
      ...limits,
      now: () => clock.now,
    });
  const linking = linkingWith(
    options?.eventsPerRun === undefined
      ? {}
      : { eventsPerRun: options.eventsPerRun },
  );
  const sendCalls = async (
    prefix: string,
    count: number,
    startAt: number,
    sharedSession?: string,
  ) => {
    for (let i = 0; i < count; i += 1) {
      const event: IngestEvent = {
        ...EVENT_TEMPLATE,
        id: `${prefix}-${String(i)}`,
        start: startAt + i * 100,
        end: startAt + i * 100 + 12.5,
        session: {
          id: sharedSession ?? `${prefix}-s-${String(i)}`,
          previousId: null,
        },
      };
      await ingest.ingest(
        source,
        {
          component: { ...COMPONENT, surfaces: [...COMPONENT.surfaces] },
          events: [event],
        },
        0,
      );
    }
  };
  return { scope, userId, sendCalls, linking, linkingWith };
}

/**
 * The open linker, reopening every journey within a second of a new event, as
 * an engine that joins by time does, with the layer and events of each link.
 */
function reachingEngine(options?: {
  readonly refuses?: (eventIds: readonly string[]) => boolean;
}) {
  const base = createJourneyLinkingEngine();
  const links: { layer: string; events: number }[] = [];
  const engine: LinkingEngine = {
    ...base,
    reach: () => ({
      journeys: (events) =>
        events
          .map((event) => ({
            fromMs: event.start - SECOND,
            toMs: (event.end ?? event.start) + SECOND,
          }))
          .sort((a, b) => a.fromMs - b.fromMs),
      witnesses: () => [],
    }),
    link: (input) => {
      links.push({ layer: input.layer, events: input.events.length });
      return options?.refuses?.(input.events.map((event) => event.id)) === true
        ? Promise.resolve({
            kind: 'refused',
            refusal: 'duplicate-span',
            detail: 'refused by the test',
          })
        : base.link(input);
    },
  };
  return { engine, links };
}

/** Which journey each event is in. */
async function journeyOfEvents(
  runtime: DatabaseRuntime,
  scope: { readonly orgId: string; readonly workspaceId: string },
) {
  const rows = await runtime.db
    .selectFrom('linked_journey_members')
    .select(['event_id', 'journey_id'])
    .where('org_id', '=', scope.orgId)
    .where('workspace_id', '=', scope.workspaceId)
    .orderBy('event_id')
    .execute();
  return Object.fromEntries(rows.map((row) => [row.event_id, row.journey_id]));
}

async function seedLimit(
  runtime: DatabaseRuntime,
  scope: { readonly orgId: string; readonly workspaceId: string },
  maxCalls: number,
  holdUntil: Date,
) {
  await runtime.db
    .insertInto('journey_linking_window_limits')
    .values({
      org_id: scope.orgId,
      workspace_id: scope.workspaceId,
      max_calls: maxCalls,
      hold_until: holdUntil,
    })
    .onConflict((conflict) =>
      conflict.columns(['org_id', 'workspace_id']).doUpdateSet({
        max_calls: maxCalls,
        hold_until: holdUntil,
      }),
    )
    .execute();
}

async function windowLimitOf(
  runtime: DatabaseRuntime,
  scope: { readonly orgId: string; readonly workspaceId: string },
) {
  const row = await runtime.db
    .selectFrom('journey_linking_window_limits')
    .select(['max_calls', 'hold_until'])
    .where('org_id', '=', scope.orgId)
    .where('workspace_id', '=', scope.workspaceId)
    .executeTakeFirst();
  return row ?? null;
}

describe('remembering a workspace’s linking window size after a refusal', () => {
  // Fails if someone ignores the saved cap on a fresh run or on an explicit
  // whole attempt from another chain taking turns (repeating 128 after 64 was
  // saved), ignores an explicit smaller in-flight continuation when no row
  // exists, or lets a saved cap exceed `maxCallsPerRun`.
  it('starts from the smaller of attempt and saved size across interleaved chains, in-flight continuations, and capped rows', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const base = createJourneyLinkingEngine();
      const seenEventCounts: number[] = [];
      const engine: LinkingEngine = {
        ...base,
        link: (input) => {
          seenEventCounts.push(input.events.length);
          if (input.events.length > 64)
            return Promise.resolve({
              kind: 'refused',
              refusal: 'too-large',
              detail: 'window exceeded test limit',
            });
          return base.link(input);
        },
      };
      const { scope, sendCalls, linking } = await workspace(
        runtime,
        'turns',
        clock,
        { engine, maxCallsPerRun: 256 },
      );
      await sendCalls('turns', 256, NOW.getTime() - 5 * MINUTE);

      // Chain A refused at 256 -> saves 128, hands 128 to Chain A.
      const chainA1 = await linking.link(scope);
      expect(chainA1).toMatchObject({
        kind: 'fall-back',
        maxCalls: 256,
        next: { kind: 'whole', maxCalls: 128 },
      });
      // Chain B (fresh run) starts at 128 -> refused -> saves 64.
      const chainB1 = await linking.link(scope);
      expect(chainB1).toMatchObject({
        kind: 'fall-back',
        maxCalls: 128,
        next: { kind: 'whole', maxCalls: 64 },
      });
      // Chain A resumes with its stale { kind: 'whole', maxCalls: 128 }:
      // must start from min(128, 64) = 64 instead of repeating 128.
      if (chainA1.kind !== 'fall-back') throw new Error('expected fall-back');
      const chainA2 = await linking.link(scope, chainA1.next);
      expect(chainA2).toMatchObject({
        kind: 'linked',
        maxCalls: 64,
        newEvents: 64,
        hasMoreCalls: true,
      });
      expect(seenEventCounts).toEqual([256, 128, 64]);

      // An in-flight continuation carrying an explicit smaller whole cap still
      // works when no remembered row exists, and a saved value above
      // maxCallsPerRun is capped at maxCallsPerRun.
      const capped = await workspace(runtime, 'capped', clock, {
        maxCallsPerRun: 20,
      });
      await capped.sendCalls('capped', 24, NOW.getTime() - 5 * MINUTE);
      expect(
        await capped.linking.link(capped.scope, { kind: 'whole', maxCalls: 4 }),
      ).toMatchObject({ kind: 'linked', maxCalls: 4, newEvents: 4 });
      expect(await windowLimitOf(runtime, capped.scope)).toBeNull();

      await seedLimit(
        runtime,
        capped.scope,
        40,
        new Date(NOW.getTime() - MINUTE),
      );
      expect(await capped.linking.link(capped.scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 20,
        newEvents: 20,
        hasMoreCalls: false,
      });
      expect(await windowLimitOf(runtime, capped.scope)).toBeNull();
    });
  });

  // Fails if someone saves a remembered cap below 16 on a refused two-call
  // window, alters `next` away from 1, or saves when `maxCallsPerRun <= 16`.
  it('clamps remembered sizes at 16 when a two-call window is refused while still handing on 1', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const base = createJourneyLinkingEngine();
      let refuse = true;
      const engine: LinkingEngine = {
        ...base,
        link: (input) =>
          refuse
            ? Promise.resolve({
                kind: 'refused',
                refusal: 'too-large',
                detail: 'two-call window refused',
              })
            : base.link(input),
      };
      const { scope, sendCalls, linking } = await workspace(
        runtime,
        'floor',
        clock,
        { engine, maxCallsPerRun: 32 },
      );
      await sendCalls('floor', 18, NOW.getTime() - 5 * MINUTE);

      expect(
        await linking.link(scope, { kind: 'whole', maxCalls: 2 }),
      ).toMatchObject({
        kind: 'fall-back',
        maxCalls: 2,
        next: { kind: 'whole', maxCalls: 1 },
      });
      expect((await windowLimitOf(runtime, scope))?.max_calls).toBe(16);

      refuse = false;
      expect(await linking.link(scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 16,
        newEvents: 16,
        hasMoreCalls: true,
      });

      refuse = true;
      const smallCap = await workspace(runtime, 'smallcap', clock, {
        engine,
        maxCallsPerRun: 16,
      });
      await smallCap.sendCalls('smallcap', 16, NOW.getTime() - 5 * MINUTE);
      expect(await smallCap.linking.link(smallCap.scope)).toMatchObject({
        kind: 'fall-back',
        maxCalls: 16,
        next: { kind: 'whole', maxCalls: 8 },
      });
      expect(await windowLimitOf(runtime, smallCap.scope)).toBeNull();
    });
  });

  // Fails if someone does not hold for 3x the refusal duration, lets a shorter
  // refusal overwrite a longer hold_until (omitting GREATEST), touches
  // hold_until when raising so the next full run waits again, fails to double
  // after hold_until, doubles on a partial run, or leaves the row at normal.
  it('holds for 3x refusal duration, keeps the longer hold on a shorter refusal, then doubles on consecutive full runs and leaves partial runs alone', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const base = createJourneyLinkingEngine();
      let maxAllowed = 16;
      let refuseDurationMs = 5 * MINUTE;
      const engine: LinkingEngine = {
        ...base,
        link: (input) => {
          if (input.events.length > maxAllowed) {
            clock.now = new Date(clock.now.getTime() + refuseDurationMs);
            return Promise.resolve({
              kind: 'refused',
              refusal: 'too-large',
              detail: 'window exceeded test limit',
            });
          }
          return base.link(input);
        },
      };
      const { scope, sendCalls, linking } = await workspace(
        runtime,
        'hold',
        clock,
        { engine, maxCallsPerRun: 64 },
      );
      await sendCalls('hold', 66, NOW.getTime() - 5 * MINUTE);

      // Long refusal (5m) at 64 -> saves 32, hold_until = (NOW + 5m) + 15m = NOW + 20m.
      expect(await linking.link(scope)).toMatchObject({
        kind: 'fall-back',
        maxCalls: 64,
        next: { kind: 'whole', maxCalls: 32 },
      });
      const longHoldUntil = new Date(NOW.getTime() + 20 * MINUTE);
      expect(await windowLimitOf(runtime, scope)).toEqual({
        max_calls: 32,
        hold_until: longHoldUntil,
      });

      // Short refusal (10s) at 32 -> saves 16, but GREATEST keeps NOW + 20m
      // instead of shortening hold_until to (NOW + 5m10s) + 30s.
      refuseDurationMs = 10 * SECOND;
      expect(await linking.link(scope)).toMatchObject({
        kind: 'fall-back',
        maxCalls: 32,
        next: { kind: 'whole', maxCalls: 16 },
      });
      expect(await windowLimitOf(runtime, scope)).toEqual({
        max_calls: 16,
        hold_until: longHoldUntil,
      });

      // Full run past the short refusal's 30s hold but before longHoldUntil:
      // must NOT raise 16 -> 32.
      maxAllowed = 64;
      clock.now = new Date(NOW.getTime() + 10 * MINUTE);
      expect(await linking.link(scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 16,
        newEvents: 16,
        hasMoreCalls: true,
      });
      expect(await windowLimitOf(runtime, scope)).toEqual({
        max_calls: 16,
        hold_until: longHoldUntil,
      });

      // Full run at longHoldUntil doubles 16 -> 32 without touching hold_until.
      clock.now = longHoldUntil;
      expect(await linking.link(scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 16,
        newEvents: 16,
        hasMoreCalls: true,
      });
      expect(await windowLimitOf(runtime, scope)).toEqual({
        max_calls: 32,
        hold_until: longHoldUntil,
      });

      // Next full run immediately doubles 32 -> 64 and removes the row.
      expect(await linking.link(scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 32,
        newEvents: 32,
        hasMoreCalls: true,
      });
      expect(await windowLimitOf(runtime, scope)).toBeNull();

      // Remaining 2 calls run at normal size 64.
      expect(await linking.link(scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 64,
        newEvents: 2,
        hasMoreCalls: false,
      });

      // Partial run past hold_until leaves the saved size alone.
      const partial = await workspace(runtime, 'partial', clock, {
        maxCallsPerRun: 64,
      });
      await seedLimit(runtime, partial.scope, 32, NOW);
      await partial.sendCalls('partial', 4, clock.now.getTime() - 2 * MINUTE);
      expect(await partial.linking.link(partial.scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 32,
        newEvents: 4,
        hasMoreCalls: false,
      });
      expect(await windowLimitOf(runtime, partial.scope)).toEqual({
        max_calls: 32,
        hold_until: NOW,
      });
    });
  });

  // Fails if someone leaves a floor-sized (16) row behind once the linker has
  // refused a single bad call by itself, however that call then ends.
  it.each(['proofs-only', 'skip'] as const)(
    'clears a floor-sized row when a single bad call ends as %s',
    async (ending) => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const clock = { now: NOW };
        const base = createJourneyLinkingEngine();
        const reported: Error[] = [];
        const engine: LinkingEngine = {
          ...base,
          link: (input) => {
            const hasPoison = input.events.some(
              (event) => event.id === `bad-${ending}-0`,
            );
            if (hasPoison && input.layer === 'inference')
              return Promise.resolve({
                kind: 'refused',
                refusal:
                  ending === 'proofs-only' ? 'too-large' : 'duplicate-span',
                detail: 'poison call refused',
              });
            return base.link(input);
          },
        };
        const { scope, sendCalls, linking } = await workspace(
          runtime,
          `bad-${ending}`,
          clock,
          {
            engine,
            maxCallsPerRun: 32,
            reportFailure: (error) => {
              reported.push(error);
            },
          },
        );
        await sendCalls(`bad-${ending}`, 33, NOW.getTime() - 5 * MINUTE);

        let attempt = undefined;
        let singleCallAttempt = undefined;
        for (let step = 0; step < 6; step += 1) {
          const outcome = await linking.link(scope, attempt);
          expect(outcome.kind).toBe('fall-back');
          if (outcome.kind !== 'fall-back')
            throw new Error('expected fall-back');
          if (outcome.next.kind === 'whole') {
            attempt = outcome.next;
            expect((await windowLimitOf(runtime, scope))?.max_calls).toBe(16);
          } else {
            singleCallAttempt = outcome.next;
            break;
          }
        }
        expect(singleCallAttempt?.kind).toBe(ending);
        expect(await windowLimitOf(runtime, scope)).toBeNull();

        const resolved = await linking.link(scope, singleCallAttempt);
        expect(resolved.kind).toBe(
          ending === 'proofs-only' ? 'linked' : 'skipped',
        );
        expect(await windowLimitOf(runtime, scope)).toBeNull();
        if (ending === 'skip')
          expect(reported).toEqual([expect.any(JourneyLinkRefusedError)]);

        expect(await linking.link(scope)).toMatchObject({
          kind: 'linked',
          maxCalls: 32,
          newEvents: 32,
          hasMoreCalls: false,
        });
      });
    },
  );

  // Fails if a call the run's own counts refused, with no attempt between the
  // normal size and one call, leaves nothing for the next run to start from,
  // or if the proofs-only run after it clears what it left: each run of a
  // burst would halve down from the normal size again.
  it('starts later runs from the floor when one call by itself is past what a run holds', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const { engine } = reachingEngine();
      const { scope, sendCalls, linking, linkingWith } = await workspace(
        runtime,
        'crowd-floor',
        clock,
        { engine, maxCallsPerRun: 64 },
      );
      await sendCalls('old', 6, NOW.getTime(), 'crowd');
      expect(await linking.link(scope)).toMatchObject({ kind: 'linked' });

      // The new call reopens the six steps beside it: 7 events, past 5.
      await sendCalls('new', 1, NOW.getTime() + 100);
      const small = linkingWith({ eventsPerRun: 5 });
      const refused = await small.link(scope);
      expect(refused).toMatchObject({
        kind: 'fall-back',
        maxCalls: 64,
        refusal: 'too-large',
        next: { kind: 'proofs-only' },
      });
      expect((await windowLimitOf(runtime, scope))?.max_calls).toBe(16);

      if (refused.kind !== 'fall-back') throw new Error('expected fall-back');
      expect(await small.link(scope, refused.next)).toMatchObject({
        kind: 'linked',
        newEvents: 1,
      });
      expect((await windowLimitOf(runtime, scope))?.max_calls).toBe(16);

      await sendCalls('later', 1, NOW.getTime() + MINUTE);
      expect(await small.link(scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 16,
      });
    });
  });

  // Fails if someone links a crowd's calls a run each again, takes into their
  // run, which leaves the inferred layer out, a call that would fit a whole
  // one, or goes on past that call to the next that would not.
  it('links the calls of a crowd in one run, and leaves the first that fits to a whole run', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const { engine, links } = reachingEngine();
      const crowd = await workspace(runtime, 'crowd-run', clock, {
        engine,
        maxCallsPerRun: 64,
      });
      const at = NOW.getTime();
      await crowd.sendCalls('x', 3, at, 'x');
      await crowd.sendCalls('y', 3, at, 'y');
      expect(await crowd.linking.link(crowd.scope)).toMatchObject({
        kind: 'linked',
        journeys: 2,
      });
      // A millisecond apart, so they are pending in this order.
      for (const [id, start, session] of [
        ['own', at + 100, 'own'],
        ['next', at + 200, 'next'],
        ['joins-x', at + 300, 'x'],
        ['apart', at + MINUTE, 'apart'],
        ['behind', at + 400, 'behind'],
      ] as const) {
        clock.now = new Date(clock.now.getTime() + 1);
        await crowd.sendCalls(id, 1, start, session);
      }

      links.length = 0;
      // Beside the crowd's 6 steps, a call by itself is 7 events.
      const small = crowd.linkingWith({ eventsPerRun: 6 });
      const refused = await small.link(crowd.scope);
      if (refused.kind !== 'fall-back') throw new Error('expected fall-back');
      expect(refused.next.kind).toBe('proofs-only');
      expect(await small.link(crowd.scope, refused.next)).toMatchObject({
        kind: 'linked',
        calls: 3,
        newEvents: 3,
        hasMoreCalls: true,
      });
      expect(await small.link(crowd.scope)).toMatchObject({
        kind: 'linked',
        calls: 1,
        newEvents: 1,
        hasMoreCalls: true,
      });
      // The three and the journey one of them shares a session with, then
      // the call that fits, alone and with every layer.
      expect(links).toEqual([
        { layer: 'proofs', events: 6 },
        { layer: 'inference', events: 1 },
      ]);
      const journeys = await journeyOfEvents(runtime, crowd.scope);
      expect(journeys['joins-x-0']).toBe(journeys['x-0']);
      expect(journeys).not.toHaveProperty('behind-0');
    });
  });

  // Fails if someone takes the calls to link by proofs from whatever is
  // pending first: one committed since, with an earlier receive time, was
  // never refused, and would lose the inferred layer or be skipped for it.
  it('links the call it was asked for alone when an earlier one was committed since', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const { engine } = reachingEngine();
      const crowd = await workspace(runtime, 'crowd-late', clock, {
        engine,
        maxCallsPerRun: 64,
      });
      const at = NOW.getTime();
      await crowd.sendCalls('x', 6, at, 'x');
      expect((await crowd.linking.link(crowd.scope)).kind).toBe('linked');
      for (const id of ['asked', 'behind']) {
        clock.now = new Date(clock.now.getTime() + 2);
        await crowd.sendCalls(id, 1, at + 200);
      }
      const small = crowd.linkingWith({ eventsPerRun: 6 });
      const refused = await small.link(crowd.scope);
      if (refused.kind !== 'fall-back') throw new Error('expected fall-back');

      clock.now = new Date(at + 1);
      await crowd.sendCalls('late', 1, at + MINUTE);
      clock.now = new Date(at + SECOND);
      expect(await small.link(crowd.scope, refused.next)).toMatchObject({
        kind: 'linked',
        calls: 1,
      });
      const journeys = await journeyOfEvents(runtime, crowd.scope);
      expect(journeys).toHaveProperty('asked-0');
      expect(journeys).not.toHaveProperty('late-0');
    });
  });

  // Fails if someone takes calls into one run by their crowd alone and lets
  // that run leave out journeys too long for it, as one call by itself does:
  // calls whose journeys fit one at a time would lose the join.
  it("links a crowd's calls apart when the journeys they share keys with pass a run together", async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const { engine } = reachingEngine();
      const crowd = await workspace(runtime, 'crowd-keys', clock, {
        engine,
        maxCallsPerRun: 64,
      });
      const at = NOW.getTime();
      await crowd.sendCalls('x', 5, at, 'x');
      await crowd.sendCalls('y', 5, at, 'y');
      await crowd.sendCalls('beside', 8, at, 'beside');
      expect((await crowd.linking.link(crowd.scope)).kind).toBe('linked');
      for (const session of ['x', 'y']) {
        clock.now = new Date(clock.now.getTime() + 1);
        await crowd.sendCalls(`joins-${session}`, 1, at + 200, session);
      }

      // Together they hold 12 events; each with its own journey, 6.
      const small = crowd.linkingWith({ eventsPerRun: 7 });
      for (const joined of ['x', 'y']) {
        const refused = await small.link(crowd.scope);
        if (refused.kind !== 'fall-back') throw new Error('expected fall-back');
        expect(await small.link(crowd.scope, refused.next)).toMatchObject({
          kind: 'linked',
          calls: 1,
          events: 6,
        });
        const journeys = await journeyOfEvents(runtime, crowd.scope);
        expect(journeys[`joins-${joined}-0`]).toBe(journeys[`${joined}-0`]);
      }
      expect((await small.link(crowd.scope)).kind).toBe('up-to-date');
    });
  });

  // Fails if a run is not told of a key that two of its calls' journeys hold
  // and neither call does: its proofs would weigh both journeys at once.
  it("links a crowd's calls apart when the journeys they join share a key of their own", async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const { engine } = reachingEngine();
      const callsInOneRun = async (name: string, sharedKey: boolean) => {
        const crowd = await workspace(runtime, name, clock, {
          engine,
          maxCallsPerRun: 64,
        });
        const at = NOW.getTime();
        await crowd.sendCalls('x', 3, at, 'x');
        await crowd.sendCalls('y', 3, at, 'y');
        await crowd.sendCalls('beside', 8, at, 'beside');
        expect((await crowd.linking.link(crowd.scope)).kind).toBe('linked');
        const journeys = await journeyOfEvents(runtime, crowd.scope);
        if (sharedKey)
          await runtime.db
            .insertInto('linked_journey_keys')
            .values(
              [journeys['x-0'], journeys['y-0']].map((id) => ({
                org_id: crowd.scope.orgId,
                workspace_id: crowd.scope.workspaceId,
                journey_id: id!,
                key_sha256: 'a'.repeat(64),
              })),
            )
            .execute();
        for (const session of ['x', 'y']) {
          clock.now = new Date(clock.now.getTime() + 1);
          await crowd.sendCalls(`joins-${session}`, 1, at + 200, session);
        }
        const small = crowd.linkingWith({ eventsPerRun: 8 });
        const refused = await small.link(crowd.scope);
        if (refused.kind !== 'fall-back') throw new Error('expected fall-back');
        const linked = await small.link(crowd.scope, refused.next);
        if (linked.kind !== 'linked') throw new Error('expected linked');
        return linked.calls;
      };
      expect(await callsInOneRun('crowd-keys-apart', false)).toBe(2);
      expect(await callsInOneRun('crowd-keys-shared', true)).toBe(1);
    });
  });

  // Fails if a run of several calls the linker refuses skips the first of
  // them for another's fault, is asked for again as it was, or goes back to
  // a whole link, which the crowd refuses each time.
  it('finds the one call the linker refuses among a crowd, skips it alone and links the rest', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const reported: Error[] = [];
      const { engine } = reachingEngine({
        refuses: (eventIds) => eventIds.includes('bad-0'),
      });
      const crowd = await workspace(runtime, 'crowd-bad', clock, {
        engine,
        maxCallsPerRun: 64,
        reportFailure: (error) => {
          reported.push(error);
        },
      });
      const at = NOW.getTime();
      await crowd.sendCalls('x', 6, at, 'x');
      expect((await crowd.linking.link(crowd.scope)).kind).toBe('linked');
      for (const id of ['good', 'bad', 'better']) {
        clock.now = new Date(clock.now.getTime() + 1);
        await crowd.sendCalls(id, 1, at + 200);
      }

      const small = crowd.linkingWith({ eventsPerRun: 6 });
      const attempts: (LinkAttempt | undefined)[] = [];
      let attempt: LinkAttempt | undefined;
      for (;;) {
        attempts.push(attempt);
        const outcome = await small.link(crowd.scope, attempt);
        if (outcome.kind === 'up-to-date') break;
        attempt = outcome.kind === 'fall-back' ? outcome.next : undefined;
      }

      expect(
        attempts.map((tried) =>
          tried?.kind === 'proofs-only'
            ? `proofs:${String(tried.maxCalls ?? 'all')}`
            : tried?.kind,
        ),
      ).toEqual([
        // good, bad and better; good and bad; good.
        ...[undefined, 'proofs:all', 'proofs:2', 'proofs:1'],
        // bad and better; bad; and bad is skipped.
        ...[undefined, 'proofs:all', 'proofs:1', 'skip'],
        // better.
        ...[undefined, 'proofs:all', undefined],
      ]);
      const journeys = await journeyOfEvents(runtime, crowd.scope);
      expect(journeys).toHaveProperty('good-0');
      expect(journeys).toHaveProperty('better-0');
      expect(journeys).not.toHaveProperty('bad-0');
      expect(reported).toEqual([expect.any(JourneyLinkRefusedError)]);
    });
  });

  // Fails if someone omits `workspace_id` when reading, raising, or deleting
  // a remembered window size within the same organization.
  it('isolates remembered window sizes across workspaces in the same organization', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const expired = new Date(NOW.getTime() - MINUTE);
      const one = await workspace(runtime, 'sameorg-1', clock, {
        maxCallsPerRun: 64,
      });
      const two = await workspace(runtime, 'sameorg-2', clock, {
        maxCallsPerRun: 64,
        inOrg: { orgId: one.scope.orgId, userId: one.userId },
      });
      await one.sendCalls('s1', 48, NOW.getTime() - 5 * MINUTE);
      await two.sendCalls('s2', 32, NOW.getTime() - 5 * MINUTE);

      // 1. Read isolation: both rows seeded with different sizes (16 vs 32) in
      // the same org, hold still active so neither changes on link.
      const future = new Date(NOW.getTime() + 10 * MINUTE);
      await seedLimit(runtime, two.scope, 32, future);
      await seedLimit(runtime, one.scope, 16, future);
      expect(await one.linking.link(one.scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 16,
        newEvents: 16,
      });
      expect(await two.linking.link(two.scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 32,
        newEvents: 32,
      });

      // 2. Raise isolation: both rows at 16 past hold_until; raising one must
      // leave two at 16.
      await seedLimit(runtime, one.scope, 16, expired);
      await seedLimit(runtime, two.scope, 16, expired);
      expect(await one.linking.link(one.scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 16,
        newEvents: 16,
      });
      expect((await windowLimitOf(runtime, one.scope))?.max_calls).toBe(32);
      expect((await windowLimitOf(runtime, two.scope))?.max_calls).toBe(16);

      // 3. Delete isolation: both rows at 32 past hold_until; one reaches 64
      // and deletes its row, while two must keep its row at 32.
      await seedLimit(runtime, two.scope, 32, expired);
      await one.sendCalls('s1-more', 16, NOW.getTime() - 4 * MINUTE);
      expect(await one.linking.link(one.scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 32,
        newEvents: 32,
      });
      expect(await windowLimitOf(runtime, one.scope)).toBeNull();
      expect((await windowLimitOf(runtime, two.scope))?.max_calls).toBe(32);
    });
  });

  // Fails if someone doubles unconditionally on every stored run instead of
  // checking `linkedCalls >= effectiveSaved`, or omits the CAS predicate
  // `WHERE max_calls = expectedMaxCalls` when raising a remembered cap.
  it('does not double twice when a step retries after committing or when max_calls already changed', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const expired = new Date(NOW.getTime() - MINUTE);
      const { scope, sendCalls, linking } = await workspace(
        runtime,
        'retry',
        clock,
        { maxCallsPerRun: 64 },
      );
      await seedLimit(runtime, scope, 16, expired);
      await sendCalls('retry', 34, NOW.getTime() - 5 * MINUTE);

      expect(
        await linking.link(scope, { kind: 'whole', maxCalls: 16 }),
      ).toMatchObject({ kind: 'linked', maxCalls: 16, newEvents: 16 });
      expect(await windowLimitOf(runtime, scope)).toEqual({
        max_calls: 32,
        hold_until: expired,
      });

      // Retrying the same step links 16 (< saved 32) and must NOT double to 64.
      expect(
        await linking.link(scope, { kind: 'whole', maxCalls: 16 }),
      ).toMatchObject({ kind: 'linked', maxCalls: 16, newEvents: 16 });
      expect(await windowLimitOf(runtime, scope)).toEqual({
        max_calls: 32,
        hold_until: expired,
      });

      // Concurrent change between read and post-commit raise: CAS keeps 16.
      const base = createJourneyLinkingEngine();
      const casScope: { current?: { orgId: string; workspaceId: string } } = {};
      const casEngine: LinkingEngine = {
        ...base,
        link: async (input) => {
          if (casScope.current !== undefined)
            await runtime.db
              .updateTable('journey_linking_window_limits')
              .set({ max_calls: 16 })
              .where('org_id', '=', casScope.current.orgId)
              .where('workspace_id', '=', casScope.current.workspaceId)
              .execute();
          return base.link(input);
        },
      };
      const cas = await workspace(runtime, 'cas', clock, {
        engine: casEngine,
        maxCallsPerRun: 128,
      });
      casScope.current = cas.scope;
      await seedLimit(runtime, cas.scope, 32, expired);
      await cas.sendCalls('cas', 32, NOW.getTime() - 2 * MINUTE);

      expect(await cas.linking.link(cas.scope)).toMatchObject({
        kind: 'linked',
        maxCalls: 32,
        newEvents: 32,
      });
      expect((await windowLimitOf(runtime, cas.scope))?.max_calls).toBe(16);
    });
  });

  // Fails if a database error while saving or clearing the remembered window
  // size throws out of `link()` (losing a refusal's outcome or a stored run)
  // or is swallowed without reporting a `JourneyLinkingWindowLimitError`.
  it('reports a failure to save or clear the window size without losing the refusal or stored run', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const base = createJourneyLinkingEngine();
      let refuse = true;
      const reported: Error[] = [];
      const engine: LinkingEngine = {
        ...base,
        link: (input) =>
          refuse
            ? Promise.resolve({
                kind: 'refused',
                refusal: 'too-large',
                detail: 'refused while limit table write fails',
              })
            : base.link(input),
      };
      const { scope, sendCalls, linking } = await workspace(
        runtime,
        'err',
        clock,
        {
          engine,
          maxCallsPerRun: 32,
          reportFailure: (error) => {
            reported.push(error);
          },
        },
      );
      await sendCalls('err', 18, NOW.getTime() - 5 * MINUTE);
      await seedLimit(runtime, scope, 16, new Date(NOW.getTime() - MINUTE));

      await sql`
        create or replace function fail_window_limit_write() returns trigger as $$
        begin
          raise exception 'window limit table write blocked by test';
        end;
        $$ language plpgsql;
        create trigger block_window_limit_write
          before insert or update or delete on journey_linking_window_limits
          for each row execute function fail_window_limit_write();
      `.execute(runtime.db);

      expect(await linking.link(scope)).toMatchObject({
        kind: 'fall-back',
        maxCalls: 16,
        next: { kind: 'whole', maxCalls: 8 },
      });
      expect(reported).toHaveLength(1);
      expect(reported[0]).toBeInstanceOf(JourneyLinkingWindowLimitError);
      expect(reported[0]?.cause).toBeInstanceOf(DatabaseQueryError);

      refuse = false;
      const stored = await linking.link(scope);
      expect(stored).toMatchObject({
        kind: 'linked',
        maxCalls: 16,
        newEvents: 16,
        hasMoreCalls: true,
      });
      if (stored.kind !== 'linked') throw new Error('expected linked');
      const runRow = await runtime.db
        .selectFrom('journey_linking_runs')
        .select('id')
        .where('org_id', '=', scope.orgId)
        .where('workspace_id', '=', scope.workspaceId)
        .where('id', '=', stored.runId)
        .executeTakeFirst();
      expect(runRow?.id).toBe(stored.runId);
      expect(reported).toHaveLength(2);
      expect(reported[1]).toBeInstanceOf(JourneyLinkingWindowLimitError);
      expect(reported[1]?.cause).toBeInstanceOf(DatabaseQueryError);
    });
  });
});
