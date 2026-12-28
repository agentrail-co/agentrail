import { type Kysely, sql } from 'kysely';

// Per-workspace whole-window call cap and hold deadline remembered after a
// refusal, so arrivals, continuations, and sweeps start from the smaller cap
// instead of repeating every refusal down from the normal cap.
//
// Additive: older deploys ignore this table and start from the normal cap.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table journey_linking_window_limits (
      org_id uuid not null,
      workspace_id uuid not null,
      max_calls integer not null,
      hold_until timestamptz not null,
      primary key (org_id, workspace_id),
      constraint journey_linking_window_limits_max_calls_check
        check (max_calls >= 1),
      constraint journey_linking_window_limits_workspace_fkey
        foreign key (org_id, workspace_id)
        references workspaces (org_id, id)
        on delete cascade
    )
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists journey_linking_window_limits`.execute(db);
}
