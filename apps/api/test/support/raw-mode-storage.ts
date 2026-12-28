import { sql, type DatabaseExecutor } from '@agentrail/db';

import type {
  JourneyStorageMode,
  PipelineStorage,
  RawPipelineMode,
} from '../../src/ports/raw-pipeline.js';

function column(alias: string | undefined, name: string) {
  return sql.ref(alias === undefined ? name : `${alias}.${name}`);
}

/** Core stores no raw mode of its own: the columns below stand in for an extension's. */
export const rawModeStorage: PipelineStorage = {
  mode: (alias) => sql<RawPipelineMode>`${column(alias, 'test_raw_mode')}`,
  queueOnly: () => sql<boolean>`false`,
  // Later than every call, so `dual` mode's comparison waits for none.
  queuedAt: sql<Date | null>`now() + interval '100 years'`,
  enteredAt: sql<Date | null>`null::timestamptz`,
  journeyMode: sql<JourneyStorageMode>`'postgres'::text`,
  flushedBefore: sql<Date | null>`null::timestamptz`,
  stored: (alias) =>
    sql<boolean>`(${column(alias, 'test_stored_at')} is not null)`,
  deadLettered: sql<boolean>`(test_dead_lettered_at is not null)`,
  settledWorkspaces: sql``,
};

export async function addRawModeColumns(db: DatabaseExecutor) {
  await sql`
    alter table workspaces add column test_raw_mode text
  `.execute(db);
  await sql`
    alter table journey_ingest_calls
      add column test_stored_at timestamptz,
      add column test_dead_lettered_at timestamptz
  `.execute(db);
}
