import { sql, type Kysely } from 'kysely';

/**
 * Who took the step that decided each alert outcome, as the alerts pass read
 * it: the agent, how that name is known, and its model. An outcome stored
 * before this keeps a null `agent_basis`, and its journey's own name is read
 * for it, so nothing is backfilled; `unnamed` is one the pass read and found
 * nobody named for. The columns are nullable with no default, so adding them
 * rewrites no row.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create type journey_alert_agent_basis as enum (
      'declared', 'observed', 'verified', 'unnamed'
    )
  `.execute(db);
  await sql`
    alter table journey_alert_outcomes
      add column agent text,
      add column agent_basis journey_alert_agent_basis,
      add column agent_model text,
      add constraint journey_alert_outcomes_agent_check check (
        (agent is not null) = coalesce(agent_basis <> 'unnamed', false)
      )
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table journey_alert_outcomes
      drop constraint journey_alert_outcomes_agent_check,
      drop column agent,
      drop column agent_basis,
      drop column agent_model
  `.execute(db);
  await sql`drop type journey_alert_agent_basis`.execute(db);
}
