import { type Kysely, sql } from 'kysely';

// A public scan can now end because it reached the limit on how much it reads.
// The value is added alone because a value is added in one file and first used
// in a later one.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter type agent_readiness_coverage add value if not exists 'limit_reached' before 'stopped'`.execute(
    db,
  );
}

export async function down(): Promise<void> {
  // PostgreSQL cannot drop an enum value without replacing the type. The
  // value stays, and `if not exists` lets a later up() pass over it.
}
