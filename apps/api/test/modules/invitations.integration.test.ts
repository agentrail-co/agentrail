import type { DatabaseRuntime } from '@agentrail/db';
import { sql } from 'kysely';
import { describe, expect, it, vi } from 'vitest';

import { buildApp } from '../../src/app.js';
import type { AuthTenantDependencies } from '../../src/modules/routes.js';
import { ExternalAuthAdapterError } from '../../src/ports/external-auth-error.js';
import type { ApiConfig } from '../../src/plugins/config.js';
import type {
  ExternalAuthInvitation,
  ExternalAuthMembership,
} from '../../src/ports/external-auth.js';
import type { AuthenticatedPrincipal } from '../../src/ports/external-auth-access-token.js';
import {
  invitationBuilder,
  insertActiveOrganizationGraph,
  membershipBuilder,
  userBuilder,
} from '../support/auth-tenancy-builders.js';
import { createAuthSyncOperationRecoveryService } from '../../src/modules/auth-sync-operations/recovery-service.js';
import { auditWriter } from '../../src/audit/audit-writer.js';
import { expireInvitationsWithAudit } from '../../src/modules/invitations/expire-invitations.js';
import { createLocalIdentityDirectory } from '../../src/modules/local-auth/identity-directory.js';
import { createInvitationExpiryService } from '../../src/modules/invitations/expiry-service.js';
import { withApiDatabaseTestFixture } from '../support/database.js';
import { createExternalAuthStub } from '../support/external-auth.js';
import { createEmailInvitationNotifier } from '../../src/adapters/notifications/email-invitation-notifier.js';
import type { NotificationPublisher } from '../../src/modules/notifications/notification-events.js';
import { createNotificationService } from '../../src/modules/notifications/service.js';

const NOW = new Date('2026-08-16T08:00:00.000Z');
const EXPIRES_AT = new Date('2026-08-30T08:00:00.000Z');
const PROVIDER_EXPIRES_AT = new Date('2026-08-30T08:00:00.047Z');
const config: ApiConfig = {
  appEnv: 'test',
  host: '0.0.0.0',
  port: 3001,
  corsAllowedOrigins: ['http://localhost:3000'],
  database: {
    connectionString: 'postgresql://unused',
    maxConnections: 1,
    connectionTimeoutMs: 1_000,
    idleTimeoutMs: 1_000,
  },
};

function databaseWithoutClose(runtime: DatabaseRuntime): DatabaseRuntime {
  return { ...runtime, close: () => Promise.resolve() };
}

function principal(
  externalAuthUserId: string,
  externalAuthOrgId?: string,
): AuthenticatedPrincipal {
  return {
    mode: 'direct_user',
    caller: { type: 'user', externalAuthUserId },
    authority: { externalAuthUserId },
    externalAuthSessionId: 'session-invitation-test',
    tokenId: 'token-invitation-test',
    issuedAt: new Date('2026-08-16T07:00:00.000Z'),
    expiresAt: new Date('2026-08-16T09:00:00.000Z'),
    ...(externalAuthOrgId ? { externalAuthOrgId } : {}),
  };
}

describe('organization invitations', () => {
  it('issues a 14-day invitation, privately rejects the wrong account, and accepts once for the exact verified email', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const graph = await insertActiveOrganizationGraph(runtime.db, {
        userExternalAuthId: 'external-inviting-admin',
        orgExternalAuthId: 'external-invitation-org',
      });
      const invitee = await userBuilder({
        externalAuthId: 'external-invitee',
        email: 'invitee@example.com',
      }).insert(runtime.db);
      const inactiveMembership = await membershipBuilder({
        orgId: graph.organization.id,
        userId: invitee.id,
        externalAuthId: 'external-inactive-invitee-membership',
        role: 'member',
        status: 'inactive',
      }).insert(runtime.db);
      const wrongUser = await userBuilder({
        externalAuthId: 'external-wrong-user',
        email: 'wrong@example.com',
      }).insert(runtime.db);
      let currentPrincipal = principal(
        graph.user.external_auth_id,
        graph.organization.external_auth_id!,
      );
      let providerInvitation: ExternalAuthInvitation | null = null;
      let providerMembership: ExternalAuthMembership | null = null;
      let providerCreates = 0;
      let providerAccepts = 0;
      const requested: Parameters<NotificationPublisher['publish']>[0][] = [];
      let userLookupUnavailable = false;
      const authTenant: AuthTenantDependencies = {
        accessTokenVerifier: {
          verifyAccessToken: () => Promise.resolve(currentPrincipal),
        },
        externalAuth: createExternalAuthStub({
          createInvitation: ({ externalOrgId, email, role }) => {
            providerCreates += 1;
            providerInvitation = {
              externalAuthId: 'external-invitation',
              externalOrgId,
              email,
              role,
              status: 'pending',
              issuedAt: NOW,
              expiresAt: PROVIDER_EXPIRES_AT,
              inviterExternalUserId: graph.user.external_auth_id,
              acceptedExternalUserId: null,
              updatedAt: NOW,
            };
            return Promise.resolve({
              ...providerInvitation,
              acceptanceUrl: 'https://example.test/private-invitation-token',
            });
          },
          getInvitationByToken: () => Promise.resolve(providerInvitation!),
          getUser: (externalUserId) => {
            if (userLookupUnavailable) {
              return Promise.reject(
                new ExternalAuthAdapterError('transport_outcome_unknown'),
              );
            }
            const exact = externalUserId === invitee.external_auth_id;
            return Promise.resolve({
              externalAuthId: externalUserId,
              email: exact ? invitee.email : wrongUser.email,
              emailVerified: true,
              updatedAt: NOW,
            });
          },
          acceptInvitation: () => {
            providerAccepts += 1;
            providerInvitation = {
              ...providerInvitation!,
              status: 'accepted',
              acceptedExternalUserId: invitee.external_auth_id,
              updatedAt: NOW,
            };
            providerMembership = {
              externalAuthId: 'external-invitee-membership',
              externalOrgId: graph.organization.external_auth_id!,
              externalUserId: invitee.external_auth_id,
              role: 'member',
              status: 'active',
              updatedAt: NOW,
            };
            return Promise.resolve(providerInvitation);
          },
          listMemberships: () =>
            Promise.resolve(providerMembership ? [providerMembership] : []),
        }),
        invitationNotifier: createEmailInvitationNotifier(
          createNotificationService({
            publisher: {
              publish: (event) => {
                requested.push(event);
                return Promise.resolve();
              },
              publishMany: (events) => {
                requested.push(...events);
                return Promise.resolve();
              },
            },
          }),
        ),
        now: () => NOW,
      };
      const app = await buildApp({
        config,
        database: databaseWithoutClose(runtime),
        authTenant,
      });

      const issued = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'issue-invitee',
        },
        payload: { email: ' Invitee@Example.com ', role: 'member' },
      });
      expect(issued.statusCode, issued.body).toBe(201);
      expect(issued.json()).toMatchObject({
        invitation: {
          email: 'invitee@example.com',
          status: 'pending',
          expiresAt: EXPIRES_AT.toISOString(),
        },
        authSync: 'converged',
        notificationDelivery: 'delivered',
      });
      // The email names WorkOS's link, the organization and who sent it.
      expect(requested).toEqual([
        {
          name: 'notifications/email.requested',
          data: {
            schemaVersion: 1,
            type: 'organization_invitation',
            to: 'invitee@example.com',
            data: {
              acceptance_url: 'https://example.test/private-invitation-token',
              organization_name: graph.organization.name,
              inviter_email: graph.user.email,
            },
          },
        },
      ]);
      const replayedIssue = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'issue-invitee',
        },
        payload: { email: 'invitee@example.com', role: 'member' },
      });
      expect(replayedIssue.statusCode, replayedIssue.body).toBe(201);
      expect(replayedIssue.json()).toMatchObject({
        invitation: {
          id: issued.json<{ invitation: { id: string } }>().invitation.id,
        },
      });
      expect(providerCreates).toBe(1);
      expect(requested).toHaveLength(1);
      expect(
        await runtime.db
          .selectFrom('organization_invitations')
          .selectAll()
          .where('org_id', '=', graph.organization.id)
          .executeTakeFirstOrThrow(),
      ).not.toHaveProperty('token');

      currentPrincipal = principal(wrongUser.external_auth_id);
      const wrong = await app.inject({
        method: 'POST',
        url: '/v1/invitations/accept',
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'wrong-account-attempt',
        },
        payload: { token: 'private-provider-token' },
      });
      expect(wrong.statusCode).toBe(403);
      expect(wrong.body).not.toContain('invitee@example.com');
      expect(wrong.body).not.toContain(graph.organization.name);
      const privateDecline = await app.inject({
        method: 'POST',
        url: `/v1/invitations/${issued.json<{ invitation: { id: string } }>().invitation.id}/decline`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'wrong-recipient-decline',
        },
      });
      expect(privateDecline.statusCode, privateDecline.body).toBe(404);

      currentPrincipal = principal(invitee.external_auth_id);
      userLookupUnavailable = true;
      const unavailable = await app.inject({
        method: 'POST',
        url: '/v1/invitations/accept',
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'unavailable-user-lookup',
        },
        payload: { token: 'private-provider-token' },
      });
      expect(unavailable.statusCode, unavailable.body).toBe(503);
      expect(unavailable.json()).toMatchObject({
        code: 'UPSTREAM_UNAVAILABLE',
      });
      userLookupUnavailable = false;

      const accepted = await app.inject({
        method: 'POST',
        url: '/v1/invitations/accept',
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'accept-invitee',
        },
        payload: { token: 'private-provider-token' },
      });
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json()).toMatchObject({
        invitation: { status: 'accepted' },
        membership: { role: 'member', status: 'active' },
        authSync: 'converged',
      });
      const replayedAcceptance = await app.inject({
        method: 'POST',
        url: '/v1/invitations/accept',
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'accept-invitee',
        },
        payload: { token: 'private-provider-token' },
      });
      expect(replayedAcceptance.statusCode, replayedAcceptance.body).toBe(200);
      expect(providerAccepts).toBe(1);
      expect(
        await runtime.db
          .selectFrom('organization_memberships')
          .select([
            'id',
            'external_auth_id',
            'org_id',
            'user_id',
            'role',
            'status',
          ])
          .where('org_id', '=', graph.organization.id)
          .where('user_id', '=', invitee.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        id: inactiveMembership.id,
        external_auth_id: 'external-invitee-membership',
        org_id: graph.organization.id,
        user_id: invitee.id,
        role: 'member',
        status: 'active',
      });
      expect(
        await runtime.db
          .selectFrom('audit_events')
          .select('action')
          .where('org_id', '=', graph.organization.id)
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute(),
      ).toEqual(
        expect.arrayContaining([
          { action: 'invitation.issue_requested' },
          { action: 'invitation.issued' },
          { action: 'membership.reactivated' },
          { action: 'invitation.accepted' },
        ]),
      );

      await app.close();
    });
  }, 120_000);

  it('accepts from the personal list only for the invited, verified person while the invitation is open', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const graph = await insertActiveOrganizationGraph(runtime.db, {
        userExternalAuthId: 'external-list-admin',
        orgExternalAuthId: 'external-list-org',
      });
      const invitee = await userBuilder({
        externalAuthId: 'external-list-invitee',
        email: 'list-invitee@example.com',
      }).insert(runtime.db);
      const stranger = await userBuilder({
        externalAuthId: 'external-list-stranger',
        email: 'list-stranger@example.com',
      }).insert(runtime.db);
      const invitation = await invitationBuilder({
        orgId: graph.organization.id,
        invitedBy: graph.user.id,
        externalAuthId: 'external-list-invitation',
        email: invitee.email,
        statusChangedAt: NOW,
      }).insert(runtime.db);
      let currentPrincipal = principal(stranger.external_auth_id);
      let currentTime = NOW;
      let emailVerified = true;
      let providerStatus: ExternalAuthInvitation['status'] = 'pending';
      let providerAccepts = 0;
      const providerInvitation = (): ExternalAuthInvitation => ({
        externalAuthId: invitation.external_auth_id!,
        externalOrgId: graph.organization.external_auth_id!,
        email: invitee.email,
        role: 'member',
        status: providerStatus,
        issuedAt: NOW,
        expiresAt: EXPIRES_AT,
        inviterExternalUserId: graph.user.external_auth_id,
        acceptedExternalUserId: null,
        updatedAt: NOW,
      });
      const app = await buildApp({
        config,
        database: databaseWithoutClose(runtime),
        authTenant: {
          accessTokenVerifier: {
            verifyAccessToken: () => Promise.resolve(currentPrincipal),
          },
          externalAuth: createExternalAuthStub({
            getInvitation: () =>
              Promise.resolve({
                ...providerInvitation(),
                acceptanceUrl: 'https://example.test/private-invitation-token',
              }),
            getUser: () =>
              Promise.resolve({
                externalAuthId: invitee.external_auth_id,
                email: invitee.email,
                emailVerified,
                updatedAt: NOW,
              }),
            acceptInvitation: () => {
              providerAccepts += 1;
              providerStatus = 'accepted';
              return Promise.resolve(providerInvitation());
            },
            listMemberships: () =>
              Promise.resolve([
                {
                  externalAuthId: 'external-list-membership',
                  externalOrgId: graph.organization.external_auth_id!,
                  externalUserId: invitee.external_auth_id,
                  role: 'member',
                  status: 'active',
                  updatedAt: NOW,
                },
              ]),
          }),
          now: () => currentTime,
        },
      });
      const accept = (idempotencyKey: string) =>
        app.inject({
          method: 'POST',
          url: `/v1/invitations/${invitation.id}/accept`,
          headers: {
            authorization: 'Bearer test-access-token',
            'idempotency-key': idempotencyKey,
          },
        });

      const byStranger = await accept('list-stranger');
      expect(byStranger.statusCode, byStranger.body).toBe(404);
      expect(byStranger.body).not.toContain(graph.organization.name);
      expect(byStranger.body).not.toContain(invitee.email);

      currentPrincipal = principal(invitee.external_auth_id);
      emailVerified = false;
      const unverified = await accept('list-unverified');
      expect(unverified.statusCode, unverified.body).toBe(403);
      emailVerified = true;

      currentTime = EXPIRES_AT;
      const expired = await accept('list-expired');
      expect(expired.statusCode, expired.body).toBe(409);
      currentTime = NOW;

      providerStatus = 'revoked';
      const revoked = await accept('list-revoked');
      expect(revoked.statusCode, revoked.body).toBe(409);
      providerStatus = 'pending';
      expect(providerAccepts).toBe(0);

      const accepted = await accept('list-accept');
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json()).toMatchObject({
        invitation: { id: invitation.id, status: 'accepted' },
        membership: { userId: invitee.id, role: 'member', status: 'active' },
        context: { organization: { id: graph.organization.id } },
      });
      expect(accepted.body).not.toContain('private-invitation-token');
      const replayed = await accept('list-accept');
      expect(replayed.statusCode, replayed.body).toBe(200);
      expect(replayed.json()).toEqual(accepted.json());
      const again = await accept('list-accept-again');
      expect(again.statusCode, again.body).toBe(409);
      expect(providerAccepts).toBe(1);

      await app.close();
    });
  }, 120_000);

  // Fails if someone drops the lease-owner guard before the provider call.
  it('answers the second of two identical requests sent at once with the pending operation', async () => {
    await withApiDatabaseTestFixture(
      async ({ runtime }) => {
        const graph = await insertActiveOrganizationGraph(runtime.db);
        const invitee = await userBuilder({
          externalAuthId: 'external-twice-invitee',
          email: 'twice@example.com',
        }).insert(runtime.db);
        const invitation = await invitationBuilder({
          orgId: graph.organization.id,
          invitedBy: graph.user.id,
          email: invitee.email,
          statusChangedAt: NOW,
        }).insert(runtime.db);
        const externalOrgId = graph.organization.external_auth_id!;
        const external: ExternalAuthInvitation = {
          externalAuthId: invitation.external_auth_id!,
          externalOrgId,
          email: invitee.email,
          role: 'member',
          status: 'pending',
          issuedAt: NOW,
          expiresAt: EXPIRES_AT,
          inviterExternalUserId: graph.user.external_auth_id,
          acceptedExternalUserId: null,
          updatedAt: NOW,
        };
        let releaseProvider = () => {};
        const secondAnswered = new Promise<void>((resolve) => {
          releaseProvider = resolve;
        });
        let providerAccepts = 0;
        const app = await buildApp({
          config,
          database: databaseWithoutClose(runtime),
          authTenant: {
            accessTokenVerifier: {
              verifyAccessToken: () =>
                Promise.resolve(principal(invitee.external_auth_id)),
            },
            externalAuth: createExternalAuthStub({
              getInvitation: () =>
                Promise.resolve({
                  ...external,
                  acceptanceUrl: 'https://example.test/private-token',
                }),
              getUser: () =>
                Promise.resolve({
                  externalAuthId: invitee.external_auth_id,
                  email: invitee.email,
                  emailVerified: true,
                  updatedAt: NOW,
                }),
              acceptInvitation: async () => {
                providerAccepts += 1;
                await secondAnswered;
                return { ...external, status: 'accepted' };
              },
              listMemberships: () =>
                Promise.resolve([
                  {
                    externalAuthId: 'external-twice-membership',
                    externalOrgId,
                    externalUserId: invitee.external_auth_id,
                    role: 'member',
                    status: 'active',
                    updatedAt: NOW,
                  },
                ]),
            }),
            now: () => NOW,
          },
        });
        const accept = async () => {
          const response = await app.inject({
            method: 'POST',
            url: `/v1/invitations/${invitation.id}/accept`,
            headers: {
              authorization: 'Bearer test-access-token',
              'idempotency-key': 'accept-twice',
            },
          });
          // Whichever answers first is the one that does not own the operation.
          releaseProvider();
          return response.statusCode;
        };

        // Holding the organization keeps both past the replay lookup and
        // before the reservation, where only one of them can own it.
        const answers = await runtime.db.transaction().execute(async (tx) => {
          await tx
            .selectFrom('organizations')
            .select('id')
            .where('id', '=', graph.organization.id)
            .forUpdate()
            .execute();
          const both = [accept(), accept()];
          await expect
            .poll(
              async () => {
                const { rows } = await sql<{ n: number }>`
                select count(*)::int as n from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
              `.execute(runtime.db);
                return rows[0]?.n;
              },
              { timeout: 30_000 },
            )
            .toBe(2);
          return { both };
        });
        expect((await Promise.all(answers.both)).sort()).toEqual([200, 202]);
        expect(providerAccepts).toBe(1);
        await app.close();
      },
      { maxConnections: 6 },
    );
  }, 120_000);

  describe('recovering an unfinished acceptance', () => {
    const LATER = new Date('2026-08-31T06:00:00.000Z');

    async function unfinishedAcceptance(
      runtime: DatabaseRuntime,
      input: {
        provider: ExternalAuthInvitation['status'];
        person: 'active' | 'disabled';
        sent: boolean;
        membershipRead?: ExternalAuthAdapterError;
        whileReading?: (invitation: {
          org_id: string;
          email: string;
          invited_by: string;
        }) => Promise<unknown>;
      },
    ) {
      const graph = await insertActiveOrganizationGraph(runtime.db);
      const invitee = await userBuilder({
        externalAuthId: 'external-late-invitee',
        email: 'late@example.com',
        status: input.person,
      }).insert(runtime.db);
      const invitation = await invitationBuilder({
        orgId: graph.organization.id,
        invitedBy: graph.user.id,
        email: invitee.email,
        statusChangedAt: NOW,
      }).insert(runtime.db);
      const operation = await runtime.db
        .insertInto('auth_sync_operations')
        .values({
          org_id: graph.organization.id,
          action: 'invitation_accept',
          resource_type: 'invitation',
          resource_id: invitation.id,
          initiator_type: 'user',
          initiator_user_id: invitee.id,
          initiator_ref: null,
          authority_user_id: invitee.id,
          idempotency_key: 'late-acceptance',
          request_hash: Buffer.alloc(32, 7),
          status: input.sent ? 'outcome_unknown' : 'pending',
          attempt_count: input.sent ? 1 : 0,
          next_attempt_at: NOW,
          status_changed_at: NOW,
          status_changed_by: invitee.id,
          updated_at: NOW,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const externalOrgId = graph.organization.external_auth_id!;
      const recovery = createAuthSyncOperationRecoveryService({
        database: runtime.db,
        now: () => LATER,
        externalAuth: createExternalAuthStub({
          listInvitations: () =>
            Promise.resolve([
              {
                externalAuthId: invitation.external_auth_id!,
                externalOrgId,
                email: invitee.email,
                role: 'member',
                status: input.provider,
                issuedAt: NOW,
                expiresAt: EXPIRES_AT,
                inviterExternalUserId: graph.user.external_auth_id,
                acceptedExternalUserId:
                  input.provider === 'accepted'
                    ? invitee.external_auth_id
                    : null,
                updatedAt: NOW,
              },
            ]),
          acceptInvitation: () =>
            Promise.resolve({
              externalAuthId: invitation.external_auth_id!,
              externalOrgId,
              email: invitee.email,
              role: 'member',
              status: 'accepted',
              issuedAt: NOW,
              expiresAt: EXPIRES_AT,
              inviterExternalUserId: graph.user.external_auth_id,
              acceptedExternalUserId: invitee.external_auth_id,
              updatedAt: NOW,
            }),
          listMemberships: async () => {
            await input.whileReading?.(invitation);
            if (input.membershipRead) throw input.membershipRead;
            return [
              {
                externalAuthId: 'external-late-membership',
                externalOrgId,
                externalUserId: invitee.external_auth_id,
                role: 'member',
                status: 'active',
                updatedAt: NOW,
              },
            ];
          },
        }),
      });
      return {
        graph,
        invitee,
        invitation,
        recover: async () => {
          expect(await recovery.claimDueOperations('late-run')).toEqual([
            operation.id,
          ]);
          return recovery.recover(operation.id, 'late-run');
        },
        operationStatus: async () =>
          (
            await runtime.db
              .selectFrom('auth_sync_operations')
              .select('status')
              .where('id', '=', operation.id)
              .executeTakeFirstOrThrow()
          ).status,
      };
    }

    // Fails if someone requires a pending invitation, or an active person,
    // before finishing what the provider has already accepted.
    it.each(['active', 'disabled'] as const)(
      'makes an %s person a member although the invitation was marked expired first',
      async (person) => {
        await withApiDatabaseTestFixture(async ({ runtime }) => {
          const { graph, invitee, invitation, recover } =
            await unfinishedAcceptance(runtime, {
              provider: 'accepted',
              person,
              sent: true,
            });
          expect(
            await createInvitationExpiryService({
              database: runtime.db,
            }).expireBatch({ now: LATER, limit: 10 }),
          ).toEqual({ expiredCount: 1 });

          expect(await recover()).toMatchObject({ outcome: 'succeeded' });
          expect(
            await runtime.db
              .selectFrom('organization_invitations')
              .select('status')
              .where('id', '=', invitation.id)
              .executeTakeFirstOrThrow(),
          ).toEqual({ status: 'accepted' });
          expect(
            await runtime.db
              .selectFrom('organization_memberships')
              .select(['role', 'status'])
              .where('org_id', '=', graph.organization.id)
              .where('user_id', '=', invitee.id)
              .executeTakeFirstOrThrow(),
          ).toEqual({ role: 'member', status: 'active' });
        });
      },
      120_000,
    );

    const reinvite = (
      runtime: DatabaseRuntime,
      invitation: { org_id: string; email: string; invited_by: string },
      status: 'issuing' | 'failed',
    ) =>
      runtime.db
        .insertInto('organization_invitations')
        .values({
          org_id: invitation.org_id,
          email: invitation.email,
          invited_by: invitation.invited_by,
          role: 'member',
          status,
          external_auth_id: null,
          expires_at: null,
          created_at: new Date(Date.now() + 1_000),
        })
        .returning('id')
        .executeTakeFirstOrThrow();

    // Fails if someone counts an invitation that was never sent as a decision,
    // or forgets that support also marks one it revoked as failed.
    it.each([
      ['was refused', false, 'succeeded'],
      ['was revoked by support', true, 'failed'],
    ] as const)(
      'reads why a later invitation failed: it %s',
      async (_why, bySupport, outcome) => {
        await withApiDatabaseTestFixture(async ({ runtime }) => {
          const { invitation, graph, recover } = await unfinishedAcceptance(
            runtime,
            { provider: 'accepted', person: 'active', sent: true },
          );
          await runtime.db
            .updateTable('organization_invitations')
            .set({ status: 'expired' })
            .where('id', '=', invitation.id)
            .execute();
          const later = await reinvite(runtime, invitation, 'failed');
          await runtime.db
            .insertInto('auth_sync_operations')
            .values({
              org_id: invitation.org_id,
              action: 'invitation_issue',
              resource_type: 'invitation',
              resource_id: later.id,
              initiator_type: 'user',
              initiator_user_id: graph.user.id,
              initiator_ref: null,
              authority_user_id: graph.user.id,
              idempotency_key: 'later-issue',
              request_hash: Buffer.alloc(32, 9),
              status: 'failed',
              attempt_count: 1,
              last_error_code: bySupport
                ? 'SUPPORT_INVITATION_REVOKED_ALL'
                : 'EXTERNAL_AUTH_INVALID_REQUEST',
            })
            .execute();
          expect(await recover()).toMatchObject({ outcome });
        });
      },
      120_000,
    );

    // Fails if someone closes the acceptance when an invitation starts being
    // sent during the provider's read: if that one fails, nobody joins.
    it('waits for an invitation that starts being sent while it reads the provider', async () => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const { recover, operationStatus, invitation } =
          await unfinishedAcceptance(runtime, {
            provider: 'accepted',
            person: 'active',
            sent: true,
            whileReading: async (old) => {
              await runtime.db
                .updateTable('organization_invitations')
                .set({ status: 'expired' })
                .where('email', '=', old.email)
                .execute();
              await reinvite(runtime, old, 'issuing');
            },
          });
        expect(invitation.status).toBe('pending');
        expect(await recover()).toMatchObject({ outcome: 'rescheduled' });
        expect(await operationStatus()).toBe('outcome_unknown');
      });
    }, 120_000);

    // Fails if someone lets a refused read after the provider accepted fail the
    // operation: nothing would make the person a member any more.
    it('keeps an acceptance it has just sent open when the membership cannot be read', async () => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const { recover, operationStatus } = await unfinishedAcceptance(
          runtime,
          {
            provider: 'pending',
            person: 'active',
            sent: false,
            membershipRead: new ExternalAuthAdapterError(
              'authentication_or_configuration',
            ),
          },
        );
        expect(await recover()).toMatchObject({ outcome: 'operator_required' });
        expect(await operationStatus()).toBe('in_progress');
      });
    }, 120_000);

    // Fails if someone judges our own row or the person before reading the
    // provider: the operation would be retried every day and never close.
    it.each([
      ['expired', 'expired', 'disabled', true],
      ['revoked', 'revoked', 'active', true],
      ['pending', 'pending', 'disabled', false],
    ] as const)(
      'closes one that never took effect: provider %s, ours %s, person %s, sent %s',
      async (provider, ours, person, sent) => {
        await withApiDatabaseTestFixture(async ({ runtime }) => {
          const { invitation, recover, operationStatus } =
            await unfinishedAcceptance(runtime, { provider, person, sent });
          await runtime.db
            .updateTable('organization_invitations')
            .set({ status: ours })
            .where('id', '=', invitation.id)
            .execute();
          expect(await recover()).toMatchObject({ outcome: 'failed' });
          expect(await operationStatus()).toBe('failed');
        });
      },
      120_000,
    );
  });

  // Fails if someone lets an old Admin acceptance win over what was decided
  // since, or the local directory answer with it: a removed person would be
  // back, and someone invited again as a Member would be an Admin.
  it.each([
    {
      since: 'removed',
      membership: 'inactive',
      later: null,
      outcome: 'failed',
    },
    {
      since: 'made a member',
      membership: 'active',
      later: null,
      outcome: 'succeeded',
    },
    {
      since: 'invited again',
      membership: null,
      later: 'pending',
      outcome: 'failed',
    },
    {
      since: 'invited again and revoked',
      membership: null,
      later: 'revoked',
      outcome: 'failed',
    },
    {
      since: 'invited again, not sent yet',
      membership: null,
      later: 'issuing',
      outcome: 'rescheduled',
    },
  ] as const)(
    'leaves a person who was $since since an unfinished acceptance as they are',
    async ({ membership, later, outcome }) => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const minutesAgo = (minutes: number) =>
          new Date(Date.now() - minutes * 60_000);
        const graph = await insertActiveOrganizationGraph(runtime.db);
        const externalOrgId = graph.organization.external_auth_id!;
        const invitee = await userBuilder({
          email: 'twice@example.com',
        }).insert(runtime.db);
        const old = await invitationBuilder({
          orgId: graph.organization.id,
          invitedBy: graph.user.id,
          email: invitee.email,
          role: 'admin',
          statusChangedAt: minutesAgo(15 * 24 * 60),
        }).insert(runtime.db);
        await runtime.db
          .updateTable('organization_invitations')
          .set({
            status: 'expired',
            directory_accepted_at: minutesAgo(60),
            created_at: minutesAgo(15 * 24 * 60),
          })
          .where('id', '=', old.id)
          .execute();
        const operation = await runtime.db
          .insertInto('auth_sync_operations')
          .values({
            org_id: graph.organization.id,
            action: 'invitation_accept',
            resource_type: 'invitation',
            resource_id: old.id,
            initiator_type: 'user',
            initiator_user_id: invitee.id,
            initiator_ref: null,
            authority_user_id: invitee.id,
            idempotency_key: 'old-acceptance',
            request_hash: Buffer.alloc(32, 7),
            status: 'in_progress',
            attempt_count: 1,
            next_attempt_at: minutesAgo(59),
            status_changed_at: minutesAgo(60),
            created_at: minutesAgo(60),
            updated_at: minutesAgo(60),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        if (membership) {
          await membershipBuilder({
            orgId: graph.organization.id,
            userId: invitee.id,
            role: 'member',
            status: membership,
          }).insert(runtime.db);
        }
        if (later) {
          await runtime.db
            .insertInto('organization_invitations')
            .values({
              ...invitationBuilder({
                orgId: graph.organization.id,
                invitedBy: graph.user.id,
                email: invitee.email,
                statusChangedAt: minutesAgo(5),
              }).build(),
              status: later,
              ...(later === 'issuing'
                ? { external_auth_id: null, expires_at: null }
                : {}),
              created_at: minutesAgo(5),
            })
            .execute();
        }
        const asTheyAre = membership
          ? [{ role: 'member', status: membership }]
          : [];
        const directory = createLocalIdentityDirectory({
          database: runtime.db,
          invitationKey: Buffer.alloc(32, 1),
          webAppUrl: 'https://app.example.com',
        });
        const recovery = createAuthSyncOperationRecoveryService({
          database: runtime.db,
          externalAuth: directory,
        });
        await recovery.claimDueOperations('old-run');

        expect(await recovery.recover(operation.id, 'old-run')).toMatchObject({
          outcome,
        });
        expect(
          await runtime.db
            .selectFrom('organization_memberships')
            .select(['role', 'status'])
            .where('org_id', '=', graph.organization.id)
            .where('user_id', '=', invitee.id)
            .execute(),
        ).toEqual(asTheyAre);
        expect(
          await directory.listMemberships({
            externalOrgId,
            externalUserId: invitee.external_auth_id,
            statuses: ['active', 'inactive'],
          }),
        ).toMatchObject(asTheyAre);
      });
    },
    120_000,
  );

  describe('accepting while something else changes', () => {
    async function acceptingApp(
      runtime: DatabaseRuntime,
      whileProviderAccepts: () => Promise<unknown> = () => Promise.resolve(),
      membershipRead?: ExternalAuthAdapterError,
    ) {
      const graph = await insertActiveOrganizationGraph(runtime.db);
      const invitee = await userBuilder({
        externalAuthId: 'external-racing-invitee',
        email: 'racing@example.com',
      }).insert(runtime.db);
      const invitation = await invitationBuilder({
        orgId: graph.organization.id,
        invitedBy: graph.user.id,
        email: invitee.email,
        statusChangedAt: NOW,
      }).insert(runtime.db);
      const externalOrgId = graph.organization.external_auth_id!;
      const external: ExternalAuthInvitation = {
        externalAuthId: invitation.external_auth_id!,
        externalOrgId,
        email: invitee.email,
        role: 'member',
        status: 'pending',
        issuedAt: NOW,
        expiresAt: EXPIRES_AT,
        inviterExternalUserId: graph.user.external_auth_id,
        acceptedExternalUserId: null,
        updatedAt: NOW,
      };
      const provider = { accepts: 0 };
      const app = await buildApp({
        config,
        database: databaseWithoutClose(runtime),
        authTenant: {
          accessTokenVerifier: {
            verifyAccessToken: () =>
              Promise.resolve(principal(invitee.external_auth_id)),
          },
          externalAuth: createExternalAuthStub({
            getInvitation: () =>
              Promise.resolve({
                ...external,
                acceptanceUrl: 'https://example.test/private-token',
              }),
            getUser: () =>
              Promise.resolve({
                externalAuthId: invitee.external_auth_id,
                email: invitee.email,
                emailVerified: true,
                updatedAt: NOW,
              }),
            acceptInvitation: async () => {
              provider.accepts += 1;
              await whileProviderAccepts();
              return { ...external, status: 'accepted' };
            },
            listMemberships: () =>
              membershipRead
                ? Promise.reject(membershipRead)
                : Promise.resolve([
                    {
                      externalAuthId: 'external-racing-membership',
                      externalOrgId,
                      externalUserId: invitee.external_auth_id,
                      role: 'member',
                      status: 'active',
                      updatedAt: NOW,
                    },
                  ]),
          }),
          now: () => NOW,
        },
      });
      return {
        app,
        graph,
        invitee,
        invitation,
        provider,
        accept: () =>
          app.inject({
            method: 'POST',
            url: `/v1/invitations/${invitation.id}/accept`,
            headers: {
              authorization: 'Bearer test-access-token',
              'idempotency-key': 'racing-accept',
            },
          }),
        waiting: () =>
          expect
            .poll(
              async () => {
                const { rows } = await sql<{ n: number }>`
                  select count(*)::int as n from pg_stat_activity
                  where datname = current_database() and wait_event_type = 'Lock'
                `.execute(runtime.db);
                return rows[0]?.n;
              },
              { timeout: 30_000 },
            )
            .toBe(1),
      };
    }

    // Fails if someone saves only an acceptance whose row is still pending.
    it('joins when the invitation is marked expired during the provider call', async () => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const { app, accept, invitation } = await acceptingApp(
          runtime,
          async () => {
            expect(
              await createInvitationExpiryService({
                database: runtime.db,
              }).expireBatch({ now: EXPIRES_AT, limit: 10 }),
            ).toEqual({ expiredCount: 1 });
          },
        );
        const accepted = await accept();
        expect(accepted.statusCode, accepted.body).toBe(200);
        expect(
          await runtime.db
            .selectFrom('audit_events')
            .select('metadata')
            .where('resource_id', '=', invitation.id)
            .where('action', '=', 'invitation.accepted')
            .execute(),
        ).toEqual([
          { metadata: { previousStatus: 'expired', nextStatus: 'accepted' } },
        ]);
        expect(accepted.json()).toMatchObject({
          invitation: { status: 'accepted' },
          membership: { status: 'active' },
        });
        await app.close();
      });
    }, 120_000);

    // Fails if someone reads the account without locking it: this disable is
    // not committed yet when the acceptance looks.
    it('refuses a person whose account is being disabled, before the provider is asked to accept', async () => {
      await withApiDatabaseTestFixture(
        async ({ runtime }) => {
          const { app, accept, invitee, provider, waiting } =
            await acceptingApp(runtime);
          const { answer } = await runtime.db
            .transaction()
            .execute(async (tx) => {
              await tx
                .updateTable('users')
                .set({ status: 'disabled' })
                .where('id', '=', invitee.id)
                .execute();
              const pending = accept();
              await waiting();
              return { answer: pending };
            });
          const refused = await answer;
          expect(refused.statusCode, refused.body).toBe(403);
          expect(refused.json<{ message: string }>().message).toBe(
            'Your account is not active. Contact support for help.',
          );
          expect(provider.accepts).toBe(0);
          await app.close();
        },
        { maxConnections: 6 },
      );
    }, 120_000);

    // Fails if someone saves an acceptance without looking for a later
    // invitation: the person would join with the role the Admin has replaced.
    it('yields to an invitation sent again during the provider call', async () => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const { app, accept, invitee } = await acceptingApp(
          runtime,
          async () => {
            const { id, created_at, ...sent } = await runtime.db
              .updateTable('organization_invitations')
              .set({ status: 'expired' })
              .where('email', '=', 'racing@example.com')
              .returningAll()
              .executeTakeFirstOrThrow();
            await runtime.db
              .insertInto('organization_invitations')
              .values({
                ...sent,
                status: 'pending',
                external_auth_id: `${id}-again`,
                created_at: new Date(created_at.getTime() + 1_000),
              })
              .execute();
          },
        );
        const yielded = await accept();
        expect(yielded.statusCode, yielded.body).toBe(409);
        expect(
          await runtime.db
            .selectFrom('organization_memberships')
            .select('id')
            .where('user_id', '=', invitee.id)
            .execute(),
        ).toEqual([]);
        await app.close();
      });
    }, 120_000);

    // Fails if someone saves over a membership that changed during the call:
    // a person removed meanwhile would be back.
    it('leaves a membership changed during the provider call as it is', async () => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const racing = await acceptingApp(runtime, () =>
          membershipBuilder({
            orgId: racing.graph.organization.id,
            userId: racing.invitee.id,
            role: 'member',
            status: 'inactive',
          }).insert(runtime.db),
        );
        const yielded = await racing.accept();
        expect(yielded.statusCode, yielded.body).toBe(409);
        expect(
          await runtime.db
            .selectFrom('organization_memberships')
            .select('status')
            .where('user_id', '=', racing.invitee.id)
            .execute(),
        ).toEqual([{ status: 'inactive' }]);
        await racing.app.close();
      });
    }, 120_000);

    // Fails if someone tells a person the provider has already let in that
    // they have not joined, and closes the operation that would finish it.
    it('stays pending when the provider accepted but its membership cannot be read', async () => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const { app, accept } = await acceptingApp(
          runtime,
          undefined,
          new ExternalAuthAdapterError('authentication_or_configuration'),
        );
        const reported = vi.spyOn(app, 'reportFailure');
        const pending = await accept();
        expect(pending.statusCode, pending.body).toBe(202);
        expect(pending.json()).toMatchObject({ status: 'in_progress' });
        // Asking again cannot help, so a person has to hear of it.
        expect(reported).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'authentication_or_configuration' }),
        );
        await app.close();
      });
    }, 120_000);

    // Fails if someone answers a person disabled meanwhile with the
    // organization's workspaces. They have joined all the same.
    it('keeps the organization from a person disabled during the provider call', async () => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const { app, accept, graph, invitee } = await acceptingApp(
          runtime,
          () =>
            runtime.db
              .updateTable('users')
              .set({ status: 'disabled' })
              .where('email', '=', 'racing@example.com')
              .execute(),
        );
        const refused = await accept();
        expect(refused.statusCode, refused.body).toBe(403);
        expect(refused.body).not.toContain(graph.workspace.id);
        expect(
          await runtime.db
            .selectFrom('organization_memberships')
            .select('status')
            .where('user_id', '=', invitee.id)
            .execute(),
        ).toEqual([{ status: 'active' }]);
        await app.close();
      });
    }, 120_000);

    // Fails if someone locks the organization before the account in the final
    // save: a disable takes the account first and then the organization.
    it('does not deadlock its final save with a change that locks the account first', async () => {
      await withApiDatabaseTestFixture(
        async ({ runtime }) => {
          let change: Promise<unknown> = Promise.resolve();
          const racing = await acceptingApp(
            runtime,
            () =>
              new Promise<void>((accountLocked) => {
                change = runtime.db.transaction().execute(async (tx) => {
                  await tx
                    .selectFrom('users')
                    .select('id')
                    .where('id', '=', racing.invitee.id)
                    .forUpdate()
                    .execute();
                  accountLocked();
                  await racing.waiting();
                  await tx
                    .selectFrom('organizations')
                    .select('id')
                    .where('id', '=', racing.graph.organization.id)
                    .forUpdate()
                    .execute();
                });
              }),
          );
          const accepted = await racing.accept();
          await change;
          expect(accepted.statusCode, accepted.body).toBe(200);
          await racing.app.close();
        },
        { maxConnections: 6 },
      );
    }, 120_000);

    // Fails if someone expires an invitation before locking the organization
    // its audit event names: an acceptance takes them the other way round.
    it('does not deadlock the expiry of an invitation with a save that holds the organization', async () => {
      await withApiDatabaseTestFixture(
        async ({ runtime }) => {
          const { app, graph, invitation, waiting } =
            await acceptingApp(runtime);
          const { expired } = await runtime.db
            .transaction()
            .execute(async (tx) => {
              await tx
                .selectFrom('organizations')
                .select('id')
                .where('id', '=', graph.organization.id)
                .forUpdate()
                .execute();
              const pending = runtime.db.transaction().execute((list) =>
                expireInvitationsWithAudit(list, {
                  orgId: graph.organization.id,
                  now: EXPIRES_AT,
                  audits: auditWriter,
                }),
              );
              await waiting();
              await tx
                .updateTable('organization_invitations')
                .set({ status: 'accepted' })
                .where('id', '=', invitation.id)
                .execute();
              return { expired: pending };
            });
          await expect(expired).resolves.toBeUndefined();
          await app.close();
        },
        { maxConnections: 6 },
      );
    }, 120_000);

    // Fails if someone locks the account FOR UPDATE: another acceptance's
    // final save writes the person's id while it holds the organization.
    it('does not deadlock with a save that names the person while holding the organization', async () => {
      await withApiDatabaseTestFixture(
        async ({ runtime }) => {
          const { app, accept, graph, invitee, invitation, waiting } =
            await acceptingApp(runtime);
          const { answer } = await runtime.db
            .transaction()
            .execute(async (tx) => {
              await tx
                .selectFrom('organizations')
                .select('id')
                .where('id', '=', graph.organization.id)
                .forUpdate()
                .execute();
              const pending = accept();
              await waiting();
              await tx
                .updateTable('organization_invitations')
                .set({ status_changed_by: invitee.id })
                .where('id', '=', invitation.id)
                .execute();
              return { answer: pending };
            });
          const accepted = await answer;
          expect(accepted.statusCode, accepted.body).toBe(200);
          await app.close();
        },
        { maxConnections: 6 },
      );
    }, 120_000);
  });

  it('suppresses delivery safely and rejects live-invitation and active-member duplicates before another provider write', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const graph = await insertActiveOrganizationGraph(runtime.db, {
        userExternalAuthId: 'external-conflict-admin',
        orgExternalAuthId: 'external-conflict-org',
      });
      const existingUser = await userBuilder({
        externalAuthId: 'external-existing-member',
        email: 'existing@example.com',
      }).insert(runtime.db);
      await membershipBuilder({
        orgId: graph.organization.id,
        userId: existingUser.id,
        externalAuthId: 'external-existing-membership',
        role: 'member',
      }).insert(runtime.db);
      const elapsedInvitation = await invitationBuilder({
        orgId: graph.organization.id,
        invitedBy: graph.user.id,
        email: 'elapsed@example.com',
        statusChangedAt: new Date('2026-08-01T08:00:00.000Z'),
      }).insert(runtime.db);
      let providerCreates = 0;
      const app = await buildApp({
        config,
        database: databaseWithoutClose(runtime),
        authTenant: {
          accessTokenVerifier: {
            verifyAccessToken: () =>
              Promise.resolve(
                principal(
                  graph.user.external_auth_id,
                  graph.organization.external_auth_id!,
                ),
              ),
          },
          externalAuth: createExternalAuthStub({
            createInvitation: ({ externalOrgId, email, role }) => {
              providerCreates += 1;
              return Promise.resolve({
                externalAuthId: 'external-suppressed-invitation',
                externalOrgId,
                email,
                role,
                status: 'pending',
                issuedAt: NOW,
                expiresAt: EXPIRES_AT,
                inviterExternalUserId: graph.user.external_auth_id,
                acceptedExternalUserId: null,
                updatedAt: NOW,
                acceptanceUrl: 'https://example.test/private-suppressed-token',
              });
            },
          }),
          invitationNotifier: {
            notify: () => Promise.resolve('suppressed'),
          },
          now: () => NOW,
        },
      });

      const issued = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'suppressed-invitation',
        },
        payload: { email: 'pending@example.com', role: 'member' },
      });
      expect(issued.statusCode, issued.body).toBe(201);
      expect(issued.json()).toMatchObject({
        notificationDelivery: 'suppressed',
        invitation: { email: 'pending@example.com', status: 'pending' },
      });
      expect(issued.body).not.toContain('private-suppressed-token');

      const duplicatePending = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'duplicate-pending-invitation',
        },
        payload: { email: 'pending@example.com', role: 'member' },
      });
      expect(duplicatePending.statusCode).toBe(409);

      const duplicateMember = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'duplicate-active-member',
        },
        payload: { email: existingUser.email, role: 'member' },
      });
      expect(duplicateMember.statusCode).toBe(409);
      // The reason, in the words the person inviting reads, not a bare
      // "Conflict".
      expect(duplicateMember.json<{ message: string }>().message).toBe(
        'This person is already a member of the organization.',
      );
      expect(providerCreates).toBe(1);

      const expiredDuringRevoke = await invitationBuilder({
        orgId: graph.organization.id,
        invitedBy: graph.user.id,
        email: 'expired-during-revoke@example.com',
        statusChangedAt: new Date('2026-08-01T07:00:00.000Z'),
      }).insert(runtime.db);
      const expiredRevoke = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations/${expiredDuringRevoke.id}/revoke`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'expire-during-revoke',
        },
      });
      expect(expiredRevoke.statusCode, expiredRevoke.body).toBe(409);
      expect(
        await runtime.db
          .selectFrom('organization_invitations')
          .select('status')
          .where('id', '=', expiredDuringRevoke.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: 'expired' });
      expect(
        await runtime.db
          .selectFrom('audit_events')
          .select(['action', 'resource_id'])
          .where('resource_id', '=', expiredDuringRevoke.id)
          .execute(),
      ).toEqual([
        {
          action: 'invitation.expired',
          resource_id: expiredDuringRevoke.id,
        },
      ]);

      const expiredDuringResend = await invitationBuilder({
        orgId: graph.organization.id,
        invitedBy: graph.user.id,
        email: 'expired-during-resend@example.com',
        statusChangedAt: new Date('2026-08-01T06:00:00.000Z'),
      }).insert(runtime.db);
      const expiredResend = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations/${expiredDuringResend.id}/resend`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'expire-during-resend',
        },
      });
      expect(expiredResend.statusCode, expiredResend.body).toBe(409);
      expect(
        await runtime.db
          .selectFrom('organization_invitations')
          .select('status')
          .where('id', '=', expiredDuringResend.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: 'expired' });

      const listed = await app.inject({
        method: 'GET',
        url: `/v1/organizations/${graph.organization.id}/invitations`,
        headers: { authorization: 'Bearer test-access-token' },
      });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(
        await runtime.db
          .selectFrom('organization_invitations')
          .select('status')
          .where('id', '=', elapsedInvitation.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: 'expired' });
      expect(
        await runtime.db
          .selectFrom('audit_events')
          .select(['action', 'resource_id'])
          .where('resource_id', '=', elapsedInvitation.id)
          .execute(),
      ).toEqual([
        { action: 'invitation.expired', resource_id: elapsedInvitation.id },
      ]);

      await app.close();
    });
  }, 120_000);

  it.each([
    ['transport_outcome_unknown', 'outcome_unknown'],
    ['transport_before_send', 'in_progress'],
  ] as const)(
    'keeps %s provider issuance recoverable and never notifies',
    async (kind, expectedStatus) => {
      await withApiDatabaseTestFixture(async ({ runtime }) => {
        const graph = await insertActiveOrganizationGraph(runtime.db, {
          userExternalAuthId: 'external-ambiguous-admin',
          orgExternalAuthId: 'external-ambiguous-org',
        });
        let notifications = 0;
        const app = await buildApp({
          config,
          database: databaseWithoutClose(runtime),
          authTenant: {
            accessTokenVerifier: {
              verifyAccessToken: () =>
                Promise.resolve(
                  principal(
                    graph.user.external_auth_id,
                    graph.organization.external_auth_id!,
                  ),
                ),
            },
            externalAuth: createExternalAuthStub({
              createInvitation: () =>
                Promise.reject(new ExternalAuthAdapterError(kind)),
            }),
            invitationNotifier: {
              notify: () => {
                notifications += 1;
                return Promise.resolve('delivered');
              },
            },
            now: () => NOW,
          },
        });

        const response = await app.inject({
          method: 'POST',
          url: `/v1/organizations/${graph.organization.id}/invitations`,
          headers: {
            authorization: 'Bearer test-access-token',
            'idempotency-key': `recoverable-invitation-${kind}`,
          },
          payload: { email: `${kind}@example.com`, role: 'member' },
        });
        expect(response.statusCode, response.body).toBe(202);
        expect(response.json()).toMatchObject({
          action: 'invitation_issue',
          status: expectedStatus,
        });
        expect(notifications).toBe(0);
        expect(
          await runtime.db
            .selectFrom('organization_invitations')
            .select(['status', 'external_auth_id', 'expires_at'])
            .where('org_id', '=', graph.organization.id)
            .executeTakeFirstOrThrow(),
        ).toEqual({
          status: 'issuing',
          external_auth_id: null,
          expires_at: null,
        });

        await app.close();
      });
    },
    120_000,
  );

  it('resends by revoking the old invitation and creating one linked fresh invitation', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const graph = await insertActiveOrganizationGraph(runtime.db, {
        userExternalAuthId: 'external-resend-admin',
        orgExternalAuthId: 'external-resend-org',
      });
      const invitee = await userBuilder({
        externalAuthId: 'external-resend-invitee',
        email: 'resend@example.com',
      }).insert(runtime.db);
      const oldInvitation = await invitationBuilder({
        orgId: graph.organization.id,
        invitedBy: graph.user.id,
        externalAuthId: 'external-old-invitation',
        email: invitee.email,
        statusChangedAt: NOW,
      }).insert(runtime.db);
      let currentPrincipal = principal(
        graph.user.external_auth_id,
        graph.organization.external_auth_id!,
      );
      const providerCalls: string[] = [];
      const externalOld: ExternalAuthInvitation = {
        externalAuthId: oldInvitation.external_auth_id!,
        externalOrgId: graph.organization.external_auth_id!,
        email: invitee.email,
        role: 'member',
        status: 'revoked',
        issuedAt: NOW,
        expiresAt: EXPIRES_AT,
        inviterExternalUserId: graph.user.external_auth_id,
        acceptedExternalUserId: null,
        updatedAt: NOW,
      };
      const app = await buildApp({
        config,
        database: databaseWithoutClose(runtime),
        authTenant: {
          accessTokenVerifier: {
            verifyAccessToken: () => Promise.resolve(currentPrincipal),
          },
          externalAuth: createExternalAuthStub({
            revokeInvitation: (externalInvitationId) => {
              providerCalls.push(`revoke:${externalInvitationId}`);
              return Promise.resolve(externalOld);
            },
            createInvitation: ({ externalOrgId, email, role }) => {
              providerCalls.push('create');
              return Promise.resolve({
                externalAuthId: 'external-fresh-invitation',
                externalOrgId,
                email,
                role,
                status: 'pending',
                issuedAt: NOW,
                expiresAt: PROVIDER_EXPIRES_AT,
                inviterExternalUserId: graph.user.external_auth_id,
                acceptedExternalUserId: null,
                updatedAt: NOW,
                acceptanceUrl: 'https://example.test/fresh-token',
              });
            },
            getInvitationByToken: (token) =>
              token === 'provider-missing-token'
                ? Promise.reject(new ExternalAuthAdapterError('not_found'))
                : Promise.resolve(externalOld),
            getUser: () =>
              Promise.resolve({
                externalAuthId: invitee.external_auth_id,
                email: invitee.email,
                emailVerified: true,
                updatedAt: NOW,
              }),
          }),
          now: () => NOW,
        },
      });

      const resent = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations/${oldInvitation.id}/resend`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'resend-invitation',
        },
      });
      expect(resent.statusCode, resent.body).toBe(201);
      expect(providerCalls).toEqual([
        `revoke:${oldInvitation.external_auth_id}`,
        'create',
      ]);
      const replayedResend = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations/${oldInvitation.id}/resend`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'resend-invitation',
        },
      });
      expect(replayedResend.statusCode, replayedResend.body).toBe(201);
      expect(replayedResend.json()).toMatchObject({
        invitation: {
          id: resent.json<{ invitation: { id: string } }>().invitation.id,
        },
      });
      expect(providerCalls).toEqual([
        `revoke:${oldInvitation.external_auth_id}`,
        'create',
      ]);
      const rows = await runtime.db
        .selectFrom('organization_invitations')
        .select(['id', 'status', 'supersedes_invitation_id'])
        .where('org_id', '=', graph.organization.id)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            id: oldInvitation.id,
            status: 'revoked',
            supersedes_invitation_id: null,
          },
          {
            id: resent.json<{ invitation: { id: string } }>().invitation.id,
            status: 'pending',
            supersedes_invitation_id: oldInvitation.id,
          },
        ]),
      );

      currentPrincipal = principal(invitee.external_auth_id);
      const oldToken = await app.inject({
        method: 'POST',
        url: '/v1/invitations/accept',
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'accept-old-token',
        },
        payload: { token: 'old-token' },
      });
      expect(oldToken.statusCode).toBe(409);

      const providerMissingToken = await app.inject({
        method: 'POST',
        url: '/v1/invitations/accept',
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'accept-provider-missing-token',
        },
        payload: { token: 'provider-missing-token' },
      });
      expect(providerMissingToken.statusCode).toBe(409);

      await app.close();
    });
  }, 120_000);

  it('does not create a replacement when external revocation is not confirmed', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const graph = await insertActiveOrganizationGraph(runtime.db, {
        userExternalAuthId: 'external-revoke-validation-admin',
        orgExternalAuthId: 'external-revoke-validation-org',
      });
      const oldInvitation = await invitationBuilder({
        orgId: graph.organization.id,
        invitedBy: graph.user.id,
        externalAuthId: 'external-revoke-validation-invitation',
        email: 'revoke-validation@example.com',
        statusChangedAt: NOW,
      }).insert(runtime.db);
      let creates = 0;
      const app = await buildApp({
        config,
        database: databaseWithoutClose(runtime),
        authTenant: {
          accessTokenVerifier: {
            verifyAccessToken: () =>
              Promise.resolve(
                principal(
                  graph.user.external_auth_id,
                  graph.organization.external_auth_id!,
                ),
              ),
          },
          externalAuth: createExternalAuthStub({
            revokeInvitation: () =>
              Promise.resolve({
                externalAuthId: oldInvitation.external_auth_id!,
                externalOrgId: graph.organization.external_auth_id!,
                email: oldInvitation.email,
                role: oldInvitation.role,
                status: 'pending',
                issuedAt: NOW,
                expiresAt: EXPIRES_AT,
                inviterExternalUserId: graph.user.external_auth_id,
                acceptedExternalUserId: null,
                updatedAt: NOW,
              }),
            createInvitation: () => {
              creates += 1;
              throw new Error('replacement must not be created');
            },
          }),
          now: () => NOW,
        },
      });

      const response = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations/${oldInvitation.id}/resend`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'revoke-contract-mismatch',
        },
      });

      expect(response.statusCode, response.body).toBe(202);
      expect(response.json()).toMatchObject({
        status: 'in_progress',
        errorCode: 'EXTERNAL_AUTH_CONTRACT_MISMATCH',
      });
      expect(creates).toBe(0);
      expect(
        await runtime.db
          .selectFrom('audit_events')
          .select('action')
          .where('org_id', '=', graph.organization.id)
          .execute(),
      ).toEqual(
        expect.arrayContaining([
          { action: 'invitation.revoked' },
          { action: 'invitation.resend_requested' },
        ]),
      );

      await app.close();
    });
  }, 120_000);

  it('terminalizes a rejected resend while retaining the revoked predecessor', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const graph = await insertActiveOrganizationGraph(runtime.db, {
        userExternalAuthId: 'external-resend-terminal-admin',
        orgExternalAuthId: 'external-resend-terminal-org',
      });
      const oldInvitation = await invitationBuilder({
        orgId: graph.organization.id,
        invitedBy: graph.user.id,
        externalAuthId: 'external-resend-terminal-invitation',
        email: 'resend-terminal@example.com',
        statusChangedAt: NOW,
      }).insert(runtime.db);
      const app = await buildApp({
        config,
        database: databaseWithoutClose(runtime),
        authTenant: {
          accessTokenVerifier: {
            verifyAccessToken: () =>
              Promise.resolve(
                principal(
                  graph.user.external_auth_id,
                  graph.organization.external_auth_id!,
                ),
              ),
          },
          externalAuth: createExternalAuthStub({
            revokeInvitation: () =>
              Promise.reject(new ExternalAuthAdapterError('invalid_request')),
          }),
          now: () => NOW,
        },
      });

      const response = await app.inject({
        method: 'POST',
        url: `/v1/organizations/${graph.organization.id}/invitations/${oldInvitation.id}/resend`,
        headers: {
          authorization: 'Bearer test-access-token',
          'idempotency-key': 'resend-terminal-rejection',
        },
      });
      expect(response.statusCode, response.body).toBe(502);
      expect(
        await runtime.db
          .selectFrom('organization_invitations')
          .select(['status', 'supersedes_invitation_id'])
          .where('org_id', '=', graph.organization.id)
          .execute(),
      ).toEqual(
        expect.arrayContaining([
          { status: 'revoked', supersedes_invitation_id: null },
          { status: 'failed', supersedes_invitation_id: oldInvitation.id },
        ]),
      );
      expect(
        await runtime.db
          .selectFrom('auth_sync_operations')
          .select(['status', 'last_error_code'])
          .where('idempotency_key', '=', 'resend-terminal-rejection')
          .executeTakeFirstOrThrow(),
      ).toEqual({
        status: 'failed',
        last_error_code: 'EXTERNAL_AUTH_INVALID_REQUEST',
      });
      await app.close();
    });
  }, 120_000);
});
