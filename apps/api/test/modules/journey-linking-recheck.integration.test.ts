import { sql, type DatabaseRuntime } from '@agentrail/db';
import { describe, expect, it } from 'vitest';

import { createJourneyLinkingEngine } from '../../src/adapters/journey-linking/journey-linker-engine.js';
import { insertSource } from '../../src/modules/journey-ingest/repository.js';
import { storedSecret } from '../../src/modules/journey-ingest/service.js';
import { createJourneyLinkingService } from '../../src/modules/journey-linking/service.js';
import {
  withDatabaseHooks,
  type DatabaseHooks,
} from '../../src/ports/database-hooks.js';
import {
  RawStoreUnavailableError,
  type RawEventStore,
} from '../../src/ports/raw-event-store.js';
import { insertActiveOrganizationGraph } from '../support/auth-tenancy-builders.js';
import { withApiDatabaseTestFixture } from '../support/database.js';
import {
  addRawModeColumns,
  rawModeStorage as storage,
} from '../support/raw-mode-storage.js';

const NOW = new Date('2026-09-22T12:00:00.000Z');
const MODES = ['postgres', 'dual', 'clickhouse_reads', 'clickhouse'] as const;

/** A raw store that is out: a run that has a call to read fails at it. */
const unavailable = new Proxy({} as RawEventStore, {
  get: () => () =>
    Promise.reject(new RawStoreUnavailableError('the raw store is out')),
});

interface Call {
  readonly stored?: boolean;
  readonly deadLettered?: boolean;
  readonly accepted: number;
  readonly crawlerEvents?: number;
  /** Telemetry work no run has linked. */
  readonly work?: boolean;
}

async function insertCall(
  runtime: DatabaseRuntime,
  scope: { readonly orgId: string; readonly workspaceId: string },
  sourceId: string,
  call: Call,
) {
  const { rows } = await sql<{ id: string }>`
    insert into journey_ingest_calls (
      org_id, workspace_id, source_id, component_name, component_version,
      received_at, accepted, duplicates, crawler_events,
      test_stored_at, test_dead_lettered_at
    ) values (
      ${scope.orgId}, ${scope.workspaceId}, ${sourceId}, 'recheck', '0.1.0',
      ${NOW}, ${call.accepted}, 0, ${call.crawlerEvents ?? 0},
      ${call.stored === true ? NOW : null},
      ${call.deadLettered === true ? NOW : null}
    ) returning id
  `.execute(runtime.db);
  if (call.work !== true) return;
  await sql`
    insert into journey_telemetry_work (
      org_id, workspace_id, call_id, trace_id, records
    ) values (
      ${scope.orgId}, ${scope.workspaceId}, ${rows[0]?.id},
      ${'1'.repeat(32)}, 1
    )
  `.execute(runtime.db);
}

type Ending = 'live' | 'workspace deleted' | 'organization disabled';

const EVERY_MODE = {
  postgres: true,
  dual: true,
  clickhouse_reads: true,
  clickhouse: true,
};
const POSTGRES_ONLY = {
  ...EVERY_MODE,
  clickhouse_reads: false,
  clickhouse: false,
};
const NO_MODE = { ...POSTGRES_ONLY, postgres: false, dual: false };

const STATES: {
  readonly state: string;
  readonly call: Call | null;
  readonly ending?: Ending;
  readonly waits: Record<(typeof MODES)[number], boolean>;
}[] = [
  { state: 'no call', call: null, waits: NO_MODE },
  {
    state: 'a stored call',
    call: { accepted: 1, stored: true },
    waits: EVERY_MODE,
  },
  {
    state: 'a call not stored yet',
    call: { accepted: 1 },
    waits: POSTGRES_ONLY,
  },
  {
    state: 'a dead-lettered call',
    call: { accepted: 1, deadLettered: true },
    waits: POSTGRES_ONLY,
  },
  {
    state: 'a stored call of nothing but crawler visits',
    call: { accepted: 3, crawlerEvents: 3, stored: true },
    waits: NO_MODE,
  },
  {
    state: 'telemetry work of a stored call',
    call: { accepted: 0, stored: true, work: true },
    waits: EVERY_MODE,
  },
  {
    state: 'telemetry work of a call not stored yet',
    call: { accepted: 0, work: true },
    waits: POSTGRES_ONLY,
  },
  {
    state: 'a stored call of a deleted workspace',
    call: { accepted: 1, stored: true },
    ending: 'workspace deleted',
    waits: NO_MODE,
  },
  {
    state: 'a stored call of a disabled organization',
    call: { accepted: 1, stored: true },
    ending: 'organization disabled',
    waits: NO_MODE,
  },
];

describe('whether a workspace has calls to link', () => {
  // Fails if someone answers it without the workspace being live, without its
  // raw mode (a call ClickHouse does not hold yet is not one its runs read),
  // or without its telemetry work, or changes what a run reads and not this.
  // A yes where a run finds nothing would have the re-check and the run wake
  // each other for ever, about once a minute.
  it('says yes exactly where a run finds a call, in every raw mode', async () => {
    await withApiDatabaseTestFixture(async ({ runtime: core }) => {
      await addRawModeColumns(core.db);
      const runtime = withDatabaseHooks(core, { storage } as DatabaseHooks);
      const linking = createJourneyLinkingService({
        database: runtime.db,
        // Refuses every window: a run that found a call falls back, storing
        // nothing, and one that found none never asks it.
        engine: {
          ...createJourneyLinkingEngine(),
          link: () =>
            Promise.resolve({
              kind: 'refused',
              refusal: 'too-large',
              detail: 'refused by the test',
            }),
        },
        rawReader: {
          query: () => Promise.reject(new Error('not used')),
          streamQuery: () => {
            throw new Error('not used');
          },
          openRawStore: () => unavailable,
        },
        reportFailure: (error) => {
          throw error;
        },
        now: () => NOW,
      });
      const runFindsCall = async (scope: {
        readonly orgId: string;
        readonly workspaceId: string;
      }) => {
        try {
          const { kind } = await linking.link(scope);
          return kind !== 'up-to-date' && kind !== 'workspace-gone';
        } catch (error) {
          if (error instanceof RawStoreUnavailableError) return true;
          throw error;
        }
      };

      const answers: unknown[] = [];
      for (const { state, call, ending } of STATES)
        for (const mode of MODES) {
          const graph = await insertActiveOrganizationGraph(core.db, {
            userExternalAuthId: `recheck-${mode}-${state}`,
            orgExternalAuthId: `recheck-${mode}-${state}-org`,
          });
          const scope = {
            orgId: graph.organization.id,
            workspaceId: graph.workspace.id,
          };
          await sql`
            update workspaces set test_raw_mode = ${mode}
            where org_id = ${scope.orgId} and id = ${scope.workspaceId}
          `.execute(core.db);
          if (call !== null) {
            const source = await insertSource(core.db, {
              ...scope,
              kind: 'edge',
              label: 'www edge',
              ...storedSecret(
                'edge',
                `ajs_${graph.workspace.id.padEnd(43, 'x')}`,
              ),
              createdBy: graph.user.id,
              now: NOW,
            });
            await insertCall(core, scope, source.id, call);
          }
          if (ending === 'workspace deleted')
            await sql`
              update workspaces set deleted_at = now(), deleted_by = created_by
              where org_id = ${scope.orgId} and id = ${scope.workspaceId}
            `.execute(core.db);
          if (ending === 'organization disabled')
            await sql`
              update organizations set status = 'disabled'
              where id = ${scope.orgId}
            `.execute(core.db);
          answers.push({
            state,
            mode,
            says: await linking.hasCallsToLink(scope),
            runFinds: await runFindsCall(scope),
          });
        }
      expect(answers).toEqual(
        STATES.flatMap(({ state, waits }) =>
          MODES.map((mode) => ({
            state,
            mode,
            says: waits[mode],
            runFinds: waits[mode],
          })),
        ),
      );
    });
  });
});
