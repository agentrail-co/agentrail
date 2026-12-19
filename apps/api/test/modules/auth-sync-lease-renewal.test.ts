import { describe, expect, it, vi } from 'vitest';

import {
  leaseNeedsRenewal,
  type AuthSyncOperation,
  type AuthSyncOperationLifecycle,
} from '../../src/modules/auth-sync-operations/operation-lifecycle.js';
import { createOrganizationService } from '../../src/modules/organizations/service.js';

describe('leaseNeedsRenewal', () => {
  const leaseDurationMs = 30_000;
  const startedAt = new Date('2026-12-19T09:43:36.000Z');
  const expiresAt = new Date(startedAt.getTime() + leaseDurationMs);

  // Fails if leaseNeedsRenewal always returns true or miscomputes the
  // half-lease threshold, causing redundant lease UPDATEs or missed renewals.
  it('skips renewal while more than half the lease remains, and renews once half has elapsed or ownership differs', () => {
    const freshOperation = {
      leaseToken: 'lease-1',
      leaseExpiresAt: expiresAt,
    };

    expect(
      leaseNeedsRenewal(
        freshOperation,
        'lease-1',
        new Date(startedAt.getTime() + 14_999),
        leaseDurationMs,
      ),
    ).toBe(false);
    expect(
      leaseNeedsRenewal(
        freshOperation,
        'lease-1',
        new Date(startedAt.getTime() + 15_000),
        leaseDurationMs,
      ),
    ).toBe(true);
    expect(
      leaseNeedsRenewal(
        freshOperation,
        'lease-1',
        new Date(startedAt.getTime() + 31_000),
        leaseDurationMs,
      ),
    ).toBe(true);
    expect(
      leaseNeedsRenewal(
        freshOperation,
        'other-lease',
        startedAt,
        leaseDurationMs,
      ),
    ).toBe(true);
    expect(
      leaseNeedsRenewal(
        { leaseToken: 'lease-1', leaseExpiresAt: null },
        'lease-1',
        startedAt,
        leaseDurationMs,
      ),
    ).toBe(true);
  });
});

describe('createOrganizationService lease renewal', () => {
  function createHarness(clockStepsMs: readonly number[]) {
    let clockMs = Date.parse('2026-12-19T09:43:36.000Z');
    let stepIndex = 0;
    const advance = () => {
      const delta = clockStepsMs[stepIndex] ?? 0;
      stepIndex += 1;
      clockMs += delta;
    };

    const userId = '01a28daf-0000-7000-8000-000000000001';
    const orgId = '01a28daf-7812-7f2d-849d-abe79579dbee';
    const workspaceId = '01a28daf-7815-77e3-8fcb-368f8580f04e';
    const operationId = '01a28daf-0000-7000-8000-000000000002';
    const leaseToken = '01a28daf-0000-7000-8000-000000000003';
    let currentOperation: AuthSyncOperation | null = null;

    const makeOperation = (
      overrides: Partial<AuthSyncOperation>,
    ): AuthSyncOperation => ({
      id: operationId,
      orgId,
      action: 'organization_setup',
      resourceType: 'organization',
      resourceId: orgId,
      status: 'pending',
      attribution: {
        caller: { type: 'user', userId },
        authorityUserId: userId,
        authenticationMode: 'direct_user',
      },
      idempotencyKey: 'idem-org-1',
      requestHash: Buffer.alloc(32),
      attemptCount: 0,
      nextAttemptAt: null,
      leaseToken,
      leaseExpiresAt: new Date(clockMs + 30_000),
      lastErrorCode: null,
      statusChangedAt: new Date(clockMs),
      createdAt: new Date(clockMs),
      updatedAt: new Date(clockMs),
      ...overrides,
    });

    const renewLease = vi.fn<AuthSyncOperationLifecycle['renewLease']>(
      (_executor, input) => {
        currentOperation = makeOperation({
          status: 'in_progress',
          attemptCount: 1,
          leaseToken: input.leaseToken,
          leaseExpiresAt: input.leaseExpiresAt,
          updatedAt: input.now,
        });
        return Promise.resolve(currentOperation);
      },
    );

    const operations = {
      findReplayCandidate: vi.fn(() => Promise.resolve(null)),
      findReplay: vi.fn(() => Promise.resolve(null)),
      reserveOperation: vi.fn<AuthSyncOperationLifecycle['reserveOperation']>(
        (_tx, input) => {
          currentOperation = makeOperation({
            leaseToken: input.leaseToken,
            leaseExpiresAt: input.leaseExpiresAt,
            statusChangedAt: input.now,
            createdAt: input.now,
            updatedAt: input.now,
          });
          return Promise.resolve(currentOperation);
        },
      ),
      markStarted: vi.fn<AuthSyncOperationLifecycle['markStarted']>(
        (_db, input) => {
          currentOperation = makeOperation({
            status: 'in_progress',
            attemptCount: 1,
            leaseToken: input.leaseToken,
            leaseExpiresAt: currentOperation?.leaseExpiresAt ?? null,
            nextAttemptAt: input.nextAttemptAt,
            statusChangedAt: input.now,
            updatedAt: input.now,
          });
          return Promise.resolve(currentOperation);
        },
      ),
      renewLease,
      markSucceeded: vi.fn(() =>
        Promise.resolve(makeOperation({ status: 'succeeded' })),
      ),
    } as unknown as AuthSyncOperationLifecycle;

    const fakeDb = createFakeOrgDb({ userId, orgId, workspaceId });
    const service = createOrganizationService({
      database: fakeDb as never,
      externalAuth: {
        getOrganizationByExternalId: vi.fn(() => {
          advance();
          return Promise.resolve(null);
        }),
        createOrganization: vi.fn(() => {
          advance();
          return Promise.resolve({
            externalAuthId: 'org_workos_1',
            externalId: orgId,
            name: 'Acme',
            updatedAt: new Date(clockMs),
          });
        }),
        listMemberships: vi.fn(() => {
          advance();
          return Promise.resolve([]);
        }),
        createMembership: vi.fn(() => {
          advance();
          return Promise.resolve({
            externalAuthId: 'om_workos_1',
            externalOrgId: 'org_workos_1',
            externalUserId: 'user_workos_1',
            role: 'admin' as const,
            status: 'active' as const,
            updatedAt: new Date(clockMs),
          });
        }),
        updateOrganization: vi.fn(),
      },
      inviteCodeRequired: false,
      rawPipeline: { mode: 'clickhouse' } as never,
      gettingIn: { publish: vi.fn(() => Promise.resolve()) },
      operations,
      audits: { append: vi.fn(() => Promise.resolve()) },
      now: () => new Date(clockMs),
      randomUuid: () => leaseToken,
      ingestionKey: () => 'ingest_key_1',
      reportFailure: vi.fn(),
    });

    const identity = {
      userId,
      email: 'pat@example.com',
      principal: {
        mode: 'direct_user' as const,
        authority: { externalAuthUserId: 'user_workos_1' },
      },
      attribution: {
        caller: { type: 'user' as const, userId },
        authorityUserId: userId,
        authenticationMode: 'direct_user' as const,
      },
    };

    return { service, identity, renewLease };
  }

  // Fails if createOrganizationService.create unconditionally renews a fresh
  // 30s lease before each of its four external-auth calls, reintroducing
  // repeated UPDATE auth_sync_operations writes, or skips renewing once half
  // the lease has elapsed.
  it('skips redundant lease renewals during fast WorkOS calls and renews once half the lease elapses', async () => {
    const fast = createHarness([30, 65, 35, 90]);
    const fastResult = await fast.service.create(
      fast.identity as never,
      { initialWorkspace: { websiteUrl: 'https://acme.example.com' } },
      'idem-org-fast',
    );
    expect(fastResult.kind).toBe('created');
    expect(fast.renewLease).not.toHaveBeenCalled();

    const slow = createHarness([16_000, 50, 50, 50]);
    const slowResult = await slow.service.create(
      slow.identity as never,
      { initialWorkspace: { websiteUrl: 'https://acme.example.com' } },
      'idem-org-slow',
    );
    expect(slowResult.kind).toBe('created');
    expect(slow.renewLease).toHaveBeenCalledTimes(1);
  });
});

function createFakeOrgDb(ids: {
  userId: string;
  orgId: string;
  workspaceId: string;
}) {
  const organizationRow = {
    id: ids.orgId,
    name: 'Acme',
    created_by: ids.userId,
    external_auth_id: null,
    status: 'pending_setup',
  };
  const workspaceRow = {
    id: ids.workspaceId,
    org_id: ids.orgId,
    name: 'Acme',
    website_url: 'https://acme.example.com',
    normalized_domain: 'acme.example.com',
    ingestion_key: 'ingest_key_1',
  };
  const bootstrapRow = {
    orgId: ids.orgId,
    orgName: 'Acme',
    workspaceId: ids.workspaceId,
    workspaceName: 'Acme',
    websiteUrl: 'https://acme.example.com',
    normalizedDomain: 'acme.example.com',
    ingestionKey: 'ingest_key_1',
  };

  function queryChain(result: unknown) {
    const chain: Record<string, unknown> = {
      executeTakeFirst: () => Promise.resolve(result),
      executeTakeFirstOrThrow: () => Promise.resolve(result),
      execute: () => Promise.resolve(result ? [result] : []),
    };
    const wrapped: unknown = new Proxy(chain, {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return () => wrapped;
      },
    });
    return wrapped;
  }
  const proxy = (result: unknown) => queryChain(result);

  const executor = {
    getExecutor: () => ({ plugins: [] }),
    selectFrom(table: string) {
      if (table === 'users') {
        return proxy({ id: ids.userId, status: 'active' });
      }
      if (table === 'organizations') {
        let joined = false;
        let locked = false;
        const chain: Record<string, unknown> = {
          innerJoin() {
            joined = true;
            return wrapped;
          },
          forUpdate() {
            locked = true;
            return wrapped;
          },
          executeTakeFirst: () =>
            Promise.resolve(
              joined ? bootstrapRow : locked ? organizationRow : undefined,
            ),
        };
        const wrapped: unknown = new Proxy(chain, {
          get(target, prop) {
            if (prop in target) return target[prop as string];
            return () => wrapped;
          },
        });
        return wrapped;
      }
      return proxy(undefined);
    },
    insertInto(table: string) {
      if (table === 'organizations') return proxy(organizationRow);
      if (table === 'workspaces') return proxy(workspaceRow);
      if (table === 'organization_memberships')
        return proxy({ id: 'membership_1' });
      return proxy(undefined);
    },
    updateTable(table: string) {
      if (table === 'organizations') return proxy(organizationRow);
      return proxy(undefined);
    },
    transaction() {
      return {
        execute: <T>(callback: (tx: unknown) => Promise<T>) =>
          callback(executor),
      };
    },
  };
  return executor;
}
