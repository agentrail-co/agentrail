import { sql, type DatabaseExecutor } from '@agentrail/db';

import type { TimestampIdCursor } from '../../domain/keyset-cursor.js';

export function lockActiveOrganization(
  executor: DatabaseExecutor,
  orgId: string,
) {
  return executor
    .selectFrom('organizations')
    .selectAll()
    .where('id', '=', orgId)
    .where('status', '=', 'active')
    .forUpdate()
    .executeTakeFirst();
}

/**
 * Makes one organization's removals, demotions and departures go one after
 * another until the transaction ends. Each counts the Admins that are left,
 * so two at once would each count the other's and leave none. An advisory
 * lock, not `for update` on `organizations`: every write and job in the
 * organization would wait on that.
 */
export async function lockAdminReductions(
  executor: DatabaseExecutor,
  orgId: string,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`admin-reductions:${orgId}`}, 0))`.execute(
    executor,
  );
}

/**
 * Waits for a change that disables one of these people, and holds off a new
 * one until the transaction ends. Taken before the organization, as support
 * and the identity provider's events take them: the other way round, the two
 * could deadlock.
 */
export async function keyShareUsers(
  executor: DatabaseExecutor,
  userIds: readonly string[],
): Promise<void> {
  await executor
    .selectFrom('users')
    .select('id')
    .where('id', 'in', userIds)
    .orderBy('id')
    .forKeyShare()
    .execute();
}

/**
 * Waits for a change that holds the organization `for update` while it counts
 * Admins: support or the identity provider ending an Admin's access. It is
 * the lock a foreign key check takes, so it holds up no more than an insert
 * that names the organization does.
 */
export async function keyShareOrganization(
  executor: DatabaseExecutor,
  orgId: string,
): Promise<void> {
  await executor
    .selectFrom('organizations')
    .select('id')
    .where('id', '=', orgId)
    .forKeyShare()
    .execute();
}

export function lockMembership(
  executor: DatabaseExecutor,
  input: { orgId: string; membershipId: string },
) {
  return executor
    .selectFrom('organization_memberships')
    .selectAll()
    .where('org_id', '=', input.orgId)
    .where('id', '=', input.membershipId)
    .forUpdate()
    .executeTakeFirst();
}

export function findMembershipByUser(
  executor: DatabaseExecutor,
  input: { orgId: string; userId: string },
) {
  return executor
    .selectFrom('organization_memberships')
    .selectAll()
    .where('org_id', '=', input.orgId)
    .where('user_id', '=', input.userId)
    .executeTakeFirst();
}

export async function countEffectiveAdmins(
  executor: DatabaseExecutor,
  orgId: string,
): Promise<number> {
  const row = await executor
    .selectFrom('organization_memberships')
    .innerJoin('users', 'users.id', 'organization_memberships.user_id')
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .where('organization_memberships.org_id', '=', orgId)
    .where('organization_memberships.role', '=', 'admin')
    .where('organization_memberships.status', '=', 'active')
    .where('users.status', '=', 'active')
    .executeTakeFirstOrThrow();
  return Number(row.count);
}

/** The addresses of the people countEffectiveAdmins counts, for active organizations. */
export async function listEffectiveAdminEmails(
  executor: DatabaseExecutor,
  orgId: string,
): Promise<string[]> {
  const rows = await executor
    .selectFrom('organization_memberships')
    .innerJoin(
      'organizations',
      'organizations.id',
      'organization_memberships.org_id',
    )
    .innerJoin('users', 'users.id', 'organization_memberships.user_id')
    .select('users.email')
    .where('organization_memberships.org_id', '=', orgId)
    .where('organization_memberships.role', '=', 'admin')
    .where('organization_memberships.status', '=', 'active')
    .where('organizations.status', '=', 'active')
    .where('users.status', '=', 'active')
    .execute();
  return rows.map((row) => row.email);
}

export function updateMembershipRole(
  executor: DatabaseExecutor,
  input: {
    orgId: string;
    membershipId: string;
    from: 'admin' | 'member';
    to: 'admin' | 'member';
    lifecycle: {
      status: 'active';
      status_changed_at: Date;
      status_changed_by: string | null;
      updated_at: Date;
    };
  },
) {
  return executor
    .updateTable('organization_memberships')
    .set({
      role: input.to,
      ...input.lifecycle,
    })
    .where('org_id', '=', input.orgId)
    .where('id', '=', input.membershipId)
    .where('role', '=', input.from)
    .where('status', '=', 'active')
    .returningAll()
    .executeTakeFirst();
}

export function deactivateMembership(
  executor: DatabaseExecutor,
  input: {
    orgId: string;
    membershipId: string;
    lifecycle: {
      status: 'inactive';
      status_changed_at: Date;
      status_changed_by: string | null;
      updated_at: Date;
    };
  },
) {
  return executor
    .updateTable('organization_memberships')
    .set(input.lifecycle)
    .where('org_id', '=', input.orgId)
    .where('id', '=', input.membershipId)
    .where('status', '=', 'active')
    .returningAll()
    .executeTakeFirst();
}

export function findMemberResponse(
  executor: DatabaseExecutor,
  membershipId: string,
) {
  return executor
    .selectFrom('organization_memberships')
    .innerJoin('users', 'users.id', 'organization_memberships.user_id')
    .select([
      'organization_memberships.id',
      'organization_memberships.org_id',
      'organization_memberships.user_id',
      'organization_memberships.external_auth_id',
      'organization_memberships.role',
      'organization_memberships.status',
      'organization_memberships.created_at',
      'organization_memberships.updated_at',
      'users.email',
      'users.external_auth_id as user_external_auth_id',
    ])
    .where('organization_memberships.id', '=', membershipId)
    .executeTakeFirst();
}

export function listMembershipsPage(
  executor: DatabaseExecutor,
  input: { orgId: string; cursor?: TimestampIdCursor; limit: number },
) {
  let query = executor
    .selectFrom('organization_memberships')
    .innerJoin('users', 'users.id', 'organization_memberships.user_id')
    .select([
      'organization_memberships.id',
      'organization_memberships.org_id',
      'organization_memberships.user_id',
      'organization_memberships.role',
      'organization_memberships.status',
      'organization_memberships.created_at',
      'organization_memberships.updated_at',
      'users.email',
    ])
    .where('organization_memberships.org_id', '=', input.orgId);
  const cursor = input.cursor;
  if (cursor) {
    query = query.where((expression) =>
      expression.or([
        expression(
          'organization_memberships.created_at',
          '>',
          cursor.createdAt,
        ),
        expression.and([
          expression(
            'organization_memberships.created_at',
            '=',
            cursor.createdAt,
          ),
          expression('organization_memberships.id', '>', cursor.id),
        ]),
      ]),
    );
  }
  return query
    .orderBy('organization_memberships.created_at', 'asc')
    .orderBy('organization_memberships.id', 'asc')
    .limit(input.limit)
    .execute();
}

export function findDefaultContext(executor: DatabaseExecutor, userId: string) {
  return executor
    .selectFrom('organization_memberships')
    .innerJoin(
      'organizations',
      'organizations.id',
      'organization_memberships.org_id',
    )
    .innerJoin('workspaces', 'workspaces.org_id', 'organizations.id')
    .select([
      'organizations.id as orgId',
      'organizations.name as orgName',
      'organization_memberships.role as role',
      'organization_memberships.journey_alert_emails as journeyAlertEmails',
      'workspaces.id as workspaceId',
      'workspaces.name as workspaceName',
      'workspaces.website_url as websiteUrl',
      'workspaces.normalized_domain as normalizedDomain',
    ])
    .where('organization_memberships.user_id', '=', userId)
    .where('organization_memberships.status', '=', 'active')
    .where('organizations.status', '=', 'active')
    .where('workspaces.deleted_at', 'is', null)
    .orderBy(
      sql<number>`case when organizations.created_by = ${userId} then 0 else 1 end`,
      'asc',
    )
    .orderBy('organization_memberships.created_at', 'asc')
    .orderBy('organization_memberships.id', 'asc')
    .orderBy('workspaces.created_at', 'asc')
    .orderBy('workspaces.id', 'asc')
    .limit(1)
    .executeTakeFirst();
}

export function listContextWorkspaces(
  executor: DatabaseExecutor,
  input: { orgId: string; limit: number },
) {
  return executor
    .selectFrom('workspaces')
    .select([
      'id',
      'org_id as orgId',
      'name',
      'website_url as websiteUrl',
      'normalized_domain as normalizedDomain',
      'created_at as createdAt',
    ])
    .where('org_id', '=', input.orgId)
    .where('deleted_at', 'is', null)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(input.limit)
    .execute();
}
