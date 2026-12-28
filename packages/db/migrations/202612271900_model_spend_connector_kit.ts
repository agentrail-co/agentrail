import { type Kysely, sql } from 'kysely';

// The model call that drafts a plugin's submission kit is recorded in
// model_spend like every other call that names a feature. The value is added
// alone because a value is added in one file and first used in a later one.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter type model_spend_feature add value if not exists 'connector_kit'`.execute(
    db,
  );
}

export async function down(): Promise<void> {
  // PostgreSQL cannot drop an enum value without replacing the type. The
  // value stays, and `if not exists` lets a later up() pass over it.
}
