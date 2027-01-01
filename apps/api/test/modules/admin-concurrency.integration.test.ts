import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { sql, type DatabaseRuntime } from '@agentrail/db';
import { describe, expect, it } from 'vitest';

import {
  accessContextService,
  type IdentityContext,
} from '../../src/access/access-context-service.js';
import { shareLiveWorkspaceRow } from '../../src/access/access-context-repository.js';
import { auditWriter, type AuditWriter } from '../../src/audit/audit-writer.js';
import { createAuthSyncOperationRecoveryService } from '../../src/modules/auth-sync-operations/recovery-service.js';
import { createAuthTenancySupportService } from '../../src/modules/auth-sync-operations/support-service.js';
import { createInvitationService } from '../../src/modules/invitations/service.js';
import type { MembershipService } from '../../src/modules/memberships/service-types.js';
import { createMembershipService } from '../../src/modules/memberships/service.js';
import { ExternalAuthAdapterError } from '../../src/ports/external-auth-error.js';
import type { ExternalAuthMembership } from '../../src/ports/external-auth.js';
import {
  insertActiveOrganizationGraph,
  membershipBuilder,
  userBuilder,
} from '../support/auth-tenancy-builders.js';
import { withApiDatabaseTestFixture } from '../support/database.js';
import { createExternalAuthStub } from '../support/external-auth.js';

const NOW = new Date('2026-08-16T10:00:00.000Z');

type Db = DatabaseRuntime['db'];
type Graph = Awaited<ReturnType<typeof insertActiveOrganizationGraph>>;
type Admin = Pick<Graph, 'user' | 'membership'>;
type Mode = 'leave' | 'remove' | 'demote' | 'promote';

/** Stops the first transaction that arrives, until the test releases it. */
function pauseOnce() {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    release: released.resolve,
    arrive: () => {
      reached.resolve();
      return released.promise;
    },
  };
}

/** Writes the audit event, then pauses: everything is saved, not committed. */
function pausedAudits(pause: ReturnType<typeof pauseOnce>): AuditWriter {
  return {
    ...auditWriter,
    append: async (...args) => {
      const event = await auditWriter.append(...args);
      await pause.arrive();
      return event;
    },
  };
}

/** Which came first: the request ended, or it waits for a lock. */
async function settledOrWaiting(
  db: Db,
  request: Promise<unknown>,
): Promise<'settled' | 'waiting'> {
  const settled = () => 'settled' as const;
  const ended = request.then(settled, settled);
  for (;;) {
    if ((await Promise.race([ended, sleep(10)])) === 'settled') {
      return 'settled';
    }
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `.execute(db);
    if (rows[0]!.n > 0) return 'waiting';
  }
}

async function activeAdmins(db: Db): Promise<string[]> {
  const rows = await db
    .selectFrom('organization_memberships')
    .innerJoin('users', 'users.id', 'organization_memberships.user_id')
    .select('users.id')
    .where('organization_memberships.role', '=', 'admin')
    .where('organization_memberships.status', '=', 'active')
    .where('users.status', '=', 'active')
    .execute();
  return rows.map(({ id }) => id);
}

async function disableUser(
  db: Db,
  user: Admin['user'],
  audits: AuditWriter = auditWriter,
) {
  const support = createAuthTenancySupportService({
    database: db,
    externalAuth: createExternalAuthStub(),
    audits,
  });
  const command = {
    action: 'disable-user' as const,
    resourceId: user.id,
    expectedUpdatedAt: user.updated_at,
    ticketRef: 'OPS-1',
    reasonCode: 'account_compromise' as const,
  };
  const { planHash } = await support.planDisableUser(command);
  return support.applyDisableUser({
    command,
    operatorRef: 'support@example.com',
    executionId: randomUUID(),
    planHash,
    idempotencyKey: `disable-${user.id}`,
  });
}

/** Finishes a promotion the provider made without its answer reaching us. */
async function recoverPromotion(db: Db, graph: Graph, promoted: Admin) {
  const recovery = createAuthSyncOperationRecoveryService({
    database: db,
    externalAuth: createExternalAuthStub({
      listMemberships: () =>
        Promise.resolve([
          {
            externalAuthId: promoted.membership.external_auth_id,
            externalOrgId: graph.organization.external_auth_id!,
            externalUserId: promoted.user.external_auth_id,
            role: 'admin',
            status: 'active',
            updatedAt: NOW,
          },
        ]),
    }),
    // Past the wait before a first recovery attempt.
    now: () => new Date(Date.now() + 10 * 60_000),
  });
  const [operationId] = await recovery.claimDueOperations('recovery-run');
  const summary = await recovery.recover(operationId!, 'recovery-run');
  expect(summary).toMatchObject({ outcome: 'succeeded' });
}

/** An organization with two Admins, and requests from either of them. */
async function withTwoAdmins(
  run: (input: {
    db: Db;
    graph: Graph;
    first: Admin;
    second: Admin;
    service: (options?: {
      audits?: AuditWriter;
      providerAnswers?: boolean;
    }) => MembershipService;
    act: (
      service: MembershipService,
      mode: Mode,
      input: { actor: Admin; target: Admin },
    ) => Promise<unknown>;
  }) => Promise<void>,
): Promise<void> {
  await withApiDatabaseTestFixture(
    async ({ runtime: { db } }) => {
      const graph = await insertActiveOrganizationGraph(db);
      const user = await userBuilder().insert(db);
      const membership = await membershipBuilder({
        orgId: graph.organization.id,
        userId: user.id,
      }).insert(db);
      const orgId = graph.organization.id;
      const identityOf = (admin: Admin): IdentityContext => ({
        principal: {
          mode: 'direct_user',
          caller: {
            type: 'user',
            externalAuthUserId: admin.user.external_auth_id,
          },
          authority: { externalAuthUserId: admin.user.external_auth_id },
          externalAuthOrgId: graph.organization.external_auth_id!,
          externalAuthSessionId: `session-${admin.user.id}`,
          tokenId: `token-${admin.user.id}`,
          issuedAt: NOW,
          expiresAt: new Date(NOW.getTime() + 60_000),
        },
        userId: admin.user.id,
        attribution: {
          caller: { type: 'user', userId: admin.user.id },
          authorityUserId: admin.user.id,
          authenticationMode: 'direct_user',
        },
      });
      const second = { user, membership };
      const answer = (
        externalMembershipId: string,
        change: Pick<ExternalAuthMembership, 'role' | 'status'>,
      ) =>
        Promise.resolve({
          externalAuthId: externalMembershipId,
          externalOrgId: graph.organization.external_auth_id!,
          externalUserId: [graph, second].find(
            (admin) =>
              admin.membership.external_auth_id === externalMembershipId,
          )!.user.external_auth_id,
          updatedAt: NOW,
          ...change,
        });
      await run({
        db,
        graph,
        first: graph,
        second,
        service: ({ providerAnswers = true, ...options } = {}) =>
          createMembershipService({
            database: db,
            reportFailure: (error) => {
              throw error;
            },
            externalAuth: {
              deactivateMembership: (id) =>
                answer(id, { role: 'admin', status: 'inactive' }),
              updateMembership: ({ externalMembershipId, role }) =>
                providerAnswers
                  ? answer(externalMembershipId, { role, status: 'active' })
                  : Promise.reject(
                      new ExternalAuthAdapterError('transport_outcome_unknown'),
                    ),
            },
            ...options,
          }),
        act: (service, mode, { actor, target }) => {
          const identity = identityOf(actor);
          const key = `${mode}-${actor.user.id}`;
          switch (mode) {
            case 'leave':
              return service.leave(identity, orgId, key);
            case 'remove':
              return service.remove(identity, orgId, target.membership.id, key);
            case 'demote':
            case 'promote':
              return service.updateRole(
                identity,
                orgId,
                target.membership.id,
                { role: mode === 'demote' ? 'member' : 'admin' },
                key,
              );
          }
        },
      });
    },
    { maxConnections: 6 },
  );
}

describe('last-admin concurrency', () => {
  it('rechecks admin authority under the mutation lock before issuing an invitation', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const graph = await insertActiveOrganizationGraph(runtime.db, {
        userExternalAuthId: 'external-stale-admin',
        orgExternalAuthId: 'external-stale-admin-org',
      });
      let providerCalls = 0;
      let preflightCalls = 0;
      const principal = {
        mode: 'direct_user' as const,
        caller: {
          type: 'user' as const,
          externalAuthUserId: graph.user.external_auth_id,
        },
        authority: { externalAuthUserId: graph.user.external_auth_id },
        externalAuthOrgId: graph.organization.external_auth_id!,
        externalAuthSessionId: 'session-stale-admin',
        tokenId: 'token-stale-admin',
        issuedAt: new Date('2026-08-16T09:00:00.000Z'),
        expiresAt: new Date('2026-08-16T11:00:00.000Z'),
      };
      const service = createInvitationService({
        database: runtime.db,
        reportFailure: (error) => {
          throw error;
        },
        externalAuth: createExternalAuthStub({
          createInvitation: () => {
            providerCalls += 1;
            throw new Error('provider must not be called');
          },
        }),
        accessContext: {
          ...accessContextService,
          requireOrganization: async (...args) => {
            const access = await accessContextService.requireOrganization(
              ...args,
            );
            preflightCalls += 1;
            if (preflightCalls === 1) {
              await runtime.db
                .updateTable('organization_memberships')
                .set({
                  role: 'member',
                  status_changed_at: NOW,
                  status_changed_by: graph.user.id,
                  updated_at: NOW,
                })
                .where('id', '=', graph.membership.id)
                .executeTakeFirstOrThrow();
            }
            return access;
          },
        },
        now: () => NOW,
      });

      await expect(
        service.create(
          {
            principal,
            userId: graph.user.id,
            attribution: {
              caller: { type: 'user', userId: graph.user.id },
              authorityUserId: graph.user.id,
              authenticationMode: 'direct_user',
            },
          },
          graph.organization.id,
          { email: 'blocked-after-demotion@example.com', role: 'member' },
          'stale-admin-invitation',
        ),
      ).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' });
      expect(providerCalls).toBe(0);
      expect(
        await runtime.db
          .selectFrom('organization_invitations')
          .select('id')
          .where('org_id', '=', graph.organization.id)
          .execute(),
      ).toHaveLength(0);
      expect(
        await runtime.db
          .selectFrom('auth_sync_operations')
          .select('id')
          .where('org_id', '=', graph.organization.id)
          .execute(),
      ).toHaveLength(0);
    });
  }, 120_000);

  // Fails if someone drops the turn that removals, demotions and departures
  // take: each would count the other Admin and both would go through.
  it.each([
    { mode: 'leave' as const, refused: 'LAST_ADMIN_REQUIRED' },
    { mode: 'remove' as const, refused: 'ORGANIZATION_CONTEXT_INVALID' },
    { mode: 'demote' as const, refused: 'ADMIN_REQUIRED' },
  ])(
    'keeps one Admin when two of them $mode at once',
    async ({ mode, refused }) => {
      await withTwoAdmins(async ({ db, first, second, service, act }) => {
        const pause = pauseOnce();
        const winner = act(service({ audits: pausedAudits(pause) }), mode, {
          actor: first,
          target: mode === 'leave' ? first : second,
        });
        await pause.reached;
        const waiting = act(service(), mode, {
          actor: second,
          target: mode === 'leave' ? second : first,
        });
        await settledOrWaiting(db, waiting);
        pause.release();
        await winner;
        await expect(waiting).rejects.toMatchObject({ code: refused });
        expect(await activeAdmins(db)).toHaveLength(1);
      });
    },
    120_000,
  );

  // Fails if someone drops the organization's key share: the person leaving
  // would count an Admin whose account is being disabled.
  it('keeps the last Admin while support disables the other', async () => {
    await withTwoAdmins(async ({ db, first, second, service, act }) => {
      const pause = pauseOnce();
      const disabled = disableUser(db, first.user, pausedAudits(pause));
      await pause.reached;
      const leaving = act(service(), 'leave', {
        actor: second,
        target: second,
      });
      await settledOrWaiting(db, leaving);
      pause.release();
      await disabled;
      await expect(leaving).rejects.toMatchObject({
        code: 'LAST_ADMIN_REQUIRED',
      });
      expect(await activeAdmins(db)).toEqual([second.user.id]);
    });
  }, 120_000);

  // Fails if someone drops the acting person's key share, or takes it after
  // the organization's: support locks the account first, so the two deadlock.
  it('does not deadlock a removal with a change that locks the account first', async () => {
    await withTwoAdmins(async ({ db, graph, first, second, service, act }) => {
      const { removed } = await db.transaction().execute(async (support) => {
        await support
          .selectFrom('users')
          .select('id')
          .where('id', '=', first.user.id)
          .forUpdate()
          .execute();
        const request = act(service(), 'remove', {
          actor: first,
          target: second,
        });
        await settledOrWaiting(db, request);
        await support
          .selectFrom('organizations')
          .select('id')
          .where('id', '=', graph.organization.id)
          .forUpdate()
          .execute();
        return { removed: request };
      });
      await expect(removed).resolves.toMatchObject({ kind: 'removed' });
    });
  }, 120_000);

  // Fails if someone locks the organization's row instead: each job in the
  // organization holds it shared, and a removal would wait for all of them.
  it('does not wait for a job that holds the organization', async () => {
    await withTwoAdmins(async ({ db, first, graph, service, act }) => {
      await db.transaction().execute(async (job) => {
        expect(
          await shareLiveWorkspaceRow(job, {
            orgId: graph.organization.id,
            workspaceId: graph.workspace.id,
          }),
        ).toBeDefined();
        const leaving = act(service(), 'leave', {
          actor: first,
          target: first,
        });
        expect(await settledOrWaiting(db, leaving)).toBe('settled');
        await leaving;
      });
    });
  }, 120_000);

  // Fails if someone looks for the replay after the access check: the first
  // request has just ended this person's access, so the second gets a 403.
  it('answers a departure sent twice at once with its one operation', async () => {
    await withTwoAdmins(async ({ db, first, service, act }) => {
      const pause = pauseOnce();
      const input = { actor: first, target: first };
      const winner = act(
        service({ audits: pausedAudits(pause) }),
        'leave',
        input,
      );
      await pause.reached;
      const repeated = act(service(), 'leave', input);
      await settledOrWaiting(db, repeated);
      pause.release();
      await winner;
      await expect(repeated).resolves.toMatchObject({
        kind: 'replayed',
        operation: { resourceId: first.membership.id },
      });
    });
  }, 120_000);

  // Fails if someone drops the new Admin's key share from the save that
  // promotes them, in the request or in its recovery: the last other Admin
  // would count an account that is being disabled.
  it.each(['request', 'recovery'] as const)(
    'does not count a member promoted by the %s while support disables them',
    async (promotedBy) => {
      await withTwoAdmins(
        async ({ db, graph, first, second, service, act }) => {
          await db
            .updateTable('organization_memberships')
            .set({ role: 'member' })
            .where('id', '=', second.membership.id)
            .execute();
          const promotion = { actor: first, target: second };
          if (promotedBy === 'recovery') {
            await act(
              service({ providerAnswers: false }),
              'promote',
              promotion,
            );
          }
          const pause = pauseOnce();
          const disabled = disableUser(db, second.user, pausedAudits(pause));
          await pause.reached;
          const promoted =
            promotedBy === 'recovery'
              ? recoverPromotion(db, graph, second)
              : act(service(), 'promote', promotion);
          const leaving = promoted.then(() =>
            act(service(), 'leave', { actor: first, target: first }),
          );
          await settledOrWaiting(db, leaving);
          pause.release();
          await disabled;
          await expect(leaving).rejects.toMatchObject({
            code: 'LAST_ADMIN_REQUIRED',
          });
          expect(await activeAdmins(db)).toEqual([first.user.id]);
        },
      );
    },
    120_000,
  );
});
