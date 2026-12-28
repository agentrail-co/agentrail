import { sql, type DatabaseRuntime } from '@agentrail/db';
import type { IngestEvent } from '@agentrail/capture-schema';
import { describe, expect, it } from 'vitest';

import {
  createFirstAlertService,
  createJourneyAlertsPassService,
} from '../../src/modules/journey-alerts/index.js';
import { insertOutcomes } from '../../src/modules/journey-alerts/repository.js';
import {
  readEarliestStopJourneys,
  readJobAgents,
  readJobFinishedAgents,
  readLatestStopJourneys,
  readSingleStopAgents,
  readStopFirstJourneyAgents,
  readStopJourneys,
  readStoppedAgents,
} from '../../src/modules/journey-alerts/settled-journeys.js';
import type { RawStoreReader } from '../../src/adapters/raw-store/index.js';
import {
  withDatabaseHooks,
  type DatabaseHooks,
} from '../../src/ports/database-hooks.js';
import { createNotificationService } from '../../src/modules/notifications/service.js';
import { buildWorkflowContent } from '../../src/modules/workflows/workflow-content.js';
import {
  MAILER_FACT,
  mailerSnapshot,
} from '../support/brand-vault-snapshots.js';
import { withApiDatabaseTestFixture } from '../support/database.js';
import {
  edgeEvent,
  guessingEngine,
  MINUTE,
  NOW,
  workspace,
} from '../support/journey-linking-workspace.js';
import {
  insertWorkflowVersion,
  simulationAgentBuilder,
} from '../support/simulation-builders.js';

// Who an alert names, through the alerts pass and its reads, on a journey
// whose anchor's group is Claude Code's and which a guess joined another
// group to.

const [CLAUDE, CODEX, NOBODY] = [
  'claude-code/2.0.0',
  'codex-mcp-client/0.166.0',
  'Mozilla/5.0',
];
const START = NOW.getTime() - 5 * MINUTE;
const PERIOD = {
  from: new Date(NOW.getTime() - 60 * MINUTE),
  to: new Date(NOW.getTime() + 60 * MINUTE),
};

/** A page the visit read, which is no step of the job. */
const read = (id: string, at: number, session: string, userAgent: string) =>
  edgeEvent(id, START + at, session, userAgent);

/** The job's one step, refused. */
const refused = (id: string, at: number, session: string, userAgent: string) =>
  edgeEvent(id, START + at, session, userAgent, {
    method: 'POST',
    host: 'api.mailer.test',
    path: '/emails',
    status: 422,
  });

/** A job of one step, its product's documented send-an-email request. */
const JOB = buildWorkflowContent(mailerSnapshot(), {
  title: 'Send mail',
  steps: [{ title: 'Send mail', facts: [MAILER_FACT.sendApi] }],
  results: [
    {
      title: 'Accepted',
      confirmsStep: 1,
      confirmedBy: MAILER_FACT.sendApi,
      readBack: null,
      repoFile: null,
    },
  ],
  seeds: [],
  starter: 'nextjs',
  personFirst: [],
  overlayFiles: [],
}).content;

/**
 * One visit, linked with a guess and evaluated by the alerts pass once it is
 * settled. Both agents run in simulations and each one's steps say its
 * model, so only who is named decides whether a replay runs.
 */
async function evaluatedVisit(
  runtime: DatabaseRuntime,
  events: readonly IngestEvent[],
) {
  const { db } = runtime;
  const { scope, send, linking } = await workspace(
    runtime,
    'alerts',
    { now: NOW },
    guessingEngine(),
  );
  await insertWorkflowVersion(db, { ...scope, content: JOB });
  for (const name of ['claude-code', 'codex'])
    await simulationAgentBuilder({ name }).insert(db);
  await send(events);
  // No HTTP intake takes a model; telemetry's stored steps carry one.
  await sql`
    update journey_events
    set event = jsonb_set(event, '{actor,model}', case event #>> '{actor,userAgent}'
      when ${CLAUDE} then '"claude-opus-5"'::jsonb
      else '"gpt-6-codex"'::jsonb end)
    where org_id = ${scope.orgId} and workspace_id = ${scope.workspaceId}
      and event #>> '{actor,userAgent}' in (${CLAUDE}, ${CODEX})
  `.execute(db);
  await linking.link(scope);
  const pass = createJourneyAlertsPassService({
    database: db,
    queue: { oldestMessageAgeSeconds: () => Promise.resolve(0) },
    // Past the workspace's window, so the journey is settled.
    now: () => new Date(NOW.getTime() + 48 * 60 * MINUTE),
  });
  const evaluate = () => pass.evaluate(scope, { after: null, limit: 10 });
  const { evaluated, newStopIds } = await evaluate();
  const [stopId] = newStopIds;
  if (evaluated !== 1 || stopId === undefined)
    throw new Error('The visit made no stop.');
  return { scope, stopId, evaluate };
}

type Visit = Awaited<ReturnType<typeof evaluatedVisit>>;

const outcomeOf = (runtime: DatabaseRuntime, { scope }: Visit) =>
  runtime.db
    .selectFrom('journey_alert_outcomes')
    .select(['result', 'agent', 'agent_basis', 'agent_model'])
    .where('org_id', '=', scope.orgId)
    .where('workspace_id', '=', scope.workspaceId)
    .executeTakeFirstOrThrow();

/** Who each read of a stop's journeys names, with the model where it has one. */
async function namedBy(
  { db }: DatabaseRuntime,
  { scope, stopId }: Visit,
  reader?: RawStoreReader,
) {
  const stops = { ...scope, stopIds: [stopId] };
  const window = { by: 'all' } as const;
  const of = (
    rows: readonly { agent: string | null; model?: string | null }[],
  ) =>
    rows.map(({ agent, model }) =>
      model === undefined ? { agent } : { agent, model },
    );
  return {
    singleStop: of(
      await readSingleStopAgents(db, reader, {
        ...scope,
        stopId,
        ...PERIOD,
      }),
    ),
    stopped: of(await readStoppedAgents(db, reader, { ...scope, window })),
    job: of(await readJobAgents(db, reader, { ...scope, window })),
    earliest: of(await readEarliestStopJourneys(db, reader, stops)),
    journeys: of(
      await readStopJourneys(db, reader, {
        ...scope,
        stopId,
        ...PERIOD,
        after: null,
        limit: 10,
      }),
    ),
    first: of(await readStopFirstJourneyAgents(db, reader, stops)),
    latest: of(await readLatestStopJourneys(db, reader, stops)),
  };
}

/** What `namedBy` answers where every read names this one. */
const everyRead = (agent: string | null, model: string | null) => ({
  singleStop: [{ agent, model }],
  stopped: [{ agent, model }],
  job: [{ agent, model }],
  earliest: [{ agent, model }],
  journeys: [{ agent }],
  first: [{ agent }],
  latest: [{ agent }],
});

describe('who an alert names', () => {
  // Fails if someone names an alert from its journey again, stores a step
  // nobody is named for as one from before names were (it would take the
  // journey's), names another agent for a step of the anchor's group, or
  // starts a replay for an unnamed stop.
  it.each([
    {
      step: 'another agent',
      events: [
        read('a-1', 0, 'session-a', CLAUDE),
        refused('b-1', 1_000, 'session-b', CODEX),
      ],
      stored: {
        agent: 'Codex',
        agent_basis: 'declared',
        agent_model: 'gpt-6-codex',
      },
      shown: everyRead('Codex', 'gpt-6-codex'),
      replays: true,
    },
    {
      step: 'nobody',
      events: [
        read('a-1', 0, 'session-a', CLAUDE),
        refused('b-1', 1_000, 'session-b', NOBODY),
      ],
      stored: { agent: null, agent_basis: 'unnamed', agent_model: null },
      shown: everyRead(null, null),
      replays: false,
    },
    {
      step: "the anchor's agent",
      events: [
        read('a-1', 0, 'session-a', CLAUDE),
        read('b-1', 1_000, 'session-b', CODEX),
        refused('a-2', 2_000, 'session-a', CLAUDE),
      ],
      stored: {
        agent: 'Claude Code',
        agent_basis: 'declared',
        agent_model: 'claude-opus-5',
      },
      shown: everyRead('Claude Code', 'claude-opus-5'),
      replays: true,
    },
  ])(
    'names $step where the journey stopped',
    async ({ events, stored, shown, replays }) => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const visit = await evaluatedVisit(runtime, events);
        expect(await outcomeOf(runtime, visit)).toEqual({
          result: 'stopped',
          ...stored,
        });
        expect(await namedBy(runtime, visit)).toEqual(shown);
        const alerts = createFirstAlertService({
          database: runtime.db,
          notifications: createNotificationService({
            publisher: {
              publish: () => Promise.reject(new Error('Nothing is sent.')),
              publishMany: () => Promise.reject(new Error('Nothing is sent.')),
            },
          }),
        });
        const { toLaunch } = await alerts.decideReplays(visit.scope, [
          visit.stopId,
        ]);
        expect(toLaunch).toEqual(replays ? [visit.stopId] : []);
      });
    },
  );

  // Fails if someone reads an outcome stored before names were as one nobody
  // is named for: every alert before the change would turn unnamed.
  it("keeps the journey's name on an outcome stored before names were", async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const visit = await evaluatedVisit(runtime, [
        read('a-1', 0, 'session-a', CLAUDE),
        refused('b-1', 1_000, 'session-b', CODEX),
      ]);
      await runtime.db
        .updateTable('journey_alert_outcomes')
        .set({ agent: null, agent_basis: null, agent_model: null })
        .where('org_id', '=', visit.scope.orgId)
        .where('workspace_id', '=', visit.scope.workspaceId)
        .execute();
      expect(await namedBy(runtime, visit)).toEqual(
        everyRead('Claude Code', 'claude-opus-5'),
      );
    });
  });

  // Fails if someone names a settled journey's outcomes from the journey
  // again, or stops handing the recorded agent to the counts ClickHouse
  // makes: an alert would change its agent once its journey is settled.
  it('keeps the stored agent once the journey is no longer in PostgreSQL', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const visit = await evaluatedVisit(runtime, [
        read('a-1', 0, 'session-a', CLAUDE),
        refused('b-1', 1_000, 'session-b', CODEX),
      ]);
      await runtime.db
        .deleteFrom('linked_journeys')
        .where('org_id', '=', visit.scope.orgId)
        .where('workspace_id', '=', visit.scope.workspaceId)
        .execute();
      const counted: unknown[] = [];
      const reader = {
        openSettledReader: () => ({
          findSettledJourneyHeads: (_: unknown, ids: readonly string[]) =>
            Promise.resolve(
              ids.map((id) => ({
                id,
                actor_kind: 'agent',
                actor_name: 'Claude Code',
                actor_harness: 'Claude Code',
                actor_model: 'claude-opus-5',
              })),
            ),
          countSettledOutcomeAgents: (
            _: unknown,
            outcomes: readonly unknown[],
          ) => {
            counted.push(...outcomes);
            return Promise.resolve([]);
          },
        }),
      } as unknown as RawStoreReader;
      const split = withDatabaseHooks(runtime, {
        settledReadCutoff: () => Promise.resolve(PERIOD.to),
      } as unknown as DatabaseHooks);

      expect(await namedBy(split, visit, reader)).toEqual({
        ...everyRead('Codex', 'gpt-6-codex'),
        // The counts are the settled reader's, given what the pass stored.
        singleStop: [],
        stopped: [],
        job: [],
      });
      expect(counted).toHaveLength(3);
      for (const outcome of counted)
        expect(outcome).toMatchObject({
          agent: 'Codex',
          agent_basis: 'declared',
          agent_model: 'gpt-6-codex',
        });
    });
  });

  // Fails if someone keeps the actor's basis for a harness's name, throws
  // where the identity that says a harness's was never kept (every alert of
  // the workspace would stop), or names an alert by an empty name, which no
  // alert email can carry.
  it.each([
    {
      row: 'a harness known otherwise than its actor',
      change: sql`actor_basis = 'verified'`,
      stored: { agent: 'Claude Code', agent_basis: 'declared' },
    },
    {
      row: 'a harness whose identity was not kept',
      change: sql`actor_basis = 'verified', detail = detail - 'identity'`,
      stored: { agent: 'Claude Code', agent_basis: 'verified' },
    },
    {
      row: 'an empty name',
      change: sql`actor_harness = null, actor_name = ''`,
      stored: { agent: null, agent_basis: 'unnamed' },
    },
  ])('reads how the name is known from $row', async ({ change, stored }) => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const visit = await evaluatedVisit(runtime, [
        read('a-1', 0, 'session-a', CLAUDE),
        read('b-1', 1_000, 'session-b', CODEX),
        refused('a-2', 2_000, 'session-a', CLAUDE),
      ]);
      const { orgId, workspaceId } = visit.scope;
      await sql`
        update linked_journeys set ${change}
        where org_id = ${orgId} and workspace_id = ${workspaceId}
      `.execute(runtime.db);
      await runtime.db
        .deleteFrom('journey_alert_outcomes')
        .where('org_id', '=', orgId)
        .where('workspace_id', '=', workspaceId)
        .execute();
      await visit.evaluate();
      expect(await outcomeOf(runtime, visit)).toMatchObject(stored);
    });
  });

  // Fails if someone binds a page's outcomes in one statement: PostgreSQL
  // takes 65,535 parameters, and the page would fail again on every pass.
  it('stores more outcomes than one statement can bind', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const { scope } = await workspace(
        runtime,
        'alerts',
        { now: NOW },
        guessingEngine(),
      );
      const outcomes = Array.from({ length: 5_200 }, (_, index) => ({
        journeyId: `journey:${String(index)}`,
        kind: 'none' as const,
        workflowId: null,
        workflowVersionId: null,
        result: null,
        stopId: null,
        answer: null,
        endedAt: NOW,
        agent: null,
        agentBasis: null,
        agentModel: null,
      }));
      await insertOutcomes(runtime.db, scope, outcomes);
      const { stored } = await runtime.db
        .selectFrom('journey_alert_outcomes')
        .select(sql<string>`count(*)`.as('stored'))
        .where('org_id', '=', scope.orgId)
        .where('workspace_id', '=', scope.workspaceId)
        .executeTakeFirstOrThrow();
      expect(Number(stored)).toBe(outcomes.length);
    });
  });

  // Fails if someone lets a correction, which reads no step, clear the agent
  // the pass stored: the job would be finished by the journey's own agent.
  it('keeps the stored agent when a late attempt corrects the outcome', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const visit = await evaluatedVisit(runtime, [
        read('a-1', 0, 'session-a', CLAUDE),
        refused('b-1', 1_000, 'session-b', CODEX),
      ]);
      const { workflow_id: workflowId } = await runtime.db
        .selectFrom('journey_alert_stops')
        .select('workflow_id')
        .where('org_id', '=', visit.scope.orgId)
        .where('workspace_id', '=', visit.scope.workspaceId)
        .where('id', '=', visit.stopId)
        .executeTakeFirstOrThrow();
      if (workflowId === null) throw new Error('The stop names no job.');
      await runtime.db.transaction().execute(async (tx) => {
        // The attempt alone: its tracking version, run and facts are not read.
        await sql`set local session_replication_role = replica`.execute(tx);
        await sql`
          insert into workflow_attempts (
            id, org_id, workspace_id, workflow_id, tracking_version_id,
            attempt_key, namespace_id, environment, hash_key_id,
            operation_hash, start_event_id, started_at, observation_ends_at,
            correction_ends_at, state, completed_at, completed_within_window,
            projection_run_id
          ) values (
            uuidv7(), ${visit.scope.orgId}, ${visit.scope.workspaceId},
            ${workflowId}, uuidv7(), ${'a'.repeat(64)}, uuidv7(), 'production',
            '0123456789abcdef', ${'b'.repeat(64)}, 'a-1', ${NOW},
            ${new Date(NOW.getTime() + 30 * MINUTE)},
            ${new Date(NOW.getTime() + 60 * MINUTE)},
            'completed', ${NOW}, true, uuidv7()
          )
        `.execute(tx);
      });
      await visit.evaluate();
      expect(await outcomeOf(runtime, visit)).toEqual({
        result: 'finished',
        agent: 'Codex',
        agent_basis: 'declared',
        agent_model: 'gpt-6-codex',
      });
      expect(
        await readJobFinishedAgents(runtime.db, undefined, {
          ...visit.scope,
          workflowId,
          ...PERIOD,
        }),
      ).toEqual([{ agent: 'Codex', model: 'gpt-6-codex', count: 1 }]);
    });
  });
});
