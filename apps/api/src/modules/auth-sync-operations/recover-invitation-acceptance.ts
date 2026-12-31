import type { DatabaseExecutor } from '@agentrail/db';

import { AuthSyncLeaseLostError } from './operation-lifecycle.js';
import type { AuthSyncOperation } from './operation-lifecycle.js';
import { classifyExternalAuthMutationError } from './provider-error-policy.js';
import {
  DEFAULT_RETRY_MS,
  RecoveryNeedsOperatorError,
  permitsFirstProviderWrite,
  recoveryAttribution,
} from './recovery-context.js';
import type {
  AuthSyncRecoverySummary,
  RecoveryContext,
} from './recovery-context.js';
import {
  findInvitationRecoveryContext,
  findUserRecoveryContext,
} from './recovery-repository.js';
import {
  finalizeInvitationAcceptance,
  listLaterInvitations,
  findMembershipByUser,
  lockActiveOrganization,
  lockInvitation,
  lockMembershipByUser,
  lockUser,
  upsertAcceptedMembership,
} from '../invitations/repository.js';
import { buildStatusChange } from '../../domain/lifecycle-fields.js';
import { ExternalAuthAdapterError } from '../../ports/external-auth-error.js';
import type { ExternalAuthMembership } from '../../ports/external-auth.js';
import {
  laterInvitationsDecide,
  membershipDecidedSince,
} from '../invitations/newer-decisions.js';

function refusesForGood(error: ExternalAuthAdapterError): boolean {
  return (
    error.kind === 'contract_mismatch' ||
    classifyExternalAuthMutationError(error, { retryAfterMs: DEFAULT_RETRY_MS })
      .type === 'terminal'
  );
}

export async function recoverInvitationAcceptance(
  deps: RecoveryContext,
  operation: AuthSyncOperation,
  ownerToken: string,
): Promise<AuthSyncRecoverySummary> {
  const at = deps.now();
  const renewed = await deps.renewBeforeProviderCall(operation, ownerToken);
  const userId = operation.attribution.authorityUserId;
  if (userId === null) {
    await deps.fail(renewed, ownerToken, 'RECOVERY_RESOURCE_INCOMPATIBLE');
    return { operationId: operation.id, outcome: 'failed' };
  }
  const [context, user] = await Promise.all([
    findInvitationRecoveryContext(deps.database, operation.resourceId),
    findUserRecoveryContext(deps.database, userId),
  ]);
  if (!context || !context.externalOrgId || !context.externalAuthId || !user) {
    await deps.fail(renewed, ownerToken, 'RECOVERY_RESOURCE_INCOMPATIBLE');
    return { operationId: operation.id, outcome: 'failed' };
  }
  const role = context.role;
  let current = await deps.renewBeforeProviderCall(renewed, ownerToken);
  const exact = (
    await deps.externalAuth.listInvitations({
      externalOrgId: context.externalOrgId,
      email: context.email,
    })
  ).filter(
    (candidate) =>
      candidate.externalAuthId === context.externalAuthId &&
      candidate.externalOrgId === context.externalOrgId &&
      candidate.email.toLowerCase() === context.email.toLowerCase() &&
      candidate.role === role,
  );
  const [onlyExactMatch] = exact;
  if (exact.length !== 1 || !onlyExactMatch) {
    await deps.reschedule(renewed, ownerToken, DEFAULT_RETRY_MS);
    return {
      operationId: operation.id,
      outcome: 'operator_required',
      error: new RecoveryNeedsOperatorError(
        `Recovering an invitation acceptance failed: WorkOS holds ${String(exact.length)} matching invitations, not one`,
      ),
    };
  }
  let externalInvitation = onlyExactMatch;
  // An accepted invitation neither expires nor can be revoked, so this one
  // was never accepted, whatever we hold it or the person as.
  if (
    externalInvitation.status === 'expired' ||
    externalInvitation.status === 'revoked'
  ) {
    await deps.failSettled(
      renewed,
      ownerToken,
      'RECOVERY_INVITATION_NOT_ACCEPTED',
    );
    return { operationId: operation.id, outcome: 'failed' };
  }
  if (context.status !== 'pending' && context.status !== 'expired') {
    await deps.fail(renewed, ownerToken, 'RECOVERY_RESOURCE_INCOMPATIBLE');
    return { operationId: operation.id, outcome: 'failed' };
  }
  if (externalInvitation.status !== 'accepted') {
    if (!permitsFirstProviderWrite(renewed)) {
      await deps.reschedule(renewed, ownerToken, DEFAULT_RETRY_MS);
      return {
        operationId: operation.id,
        outcome: 'operator_required',
        error: new RecoveryNeedsOperatorError(
          'Recovering an invitation acceptance failed: the invitation is still pending in WorkOS, and an earlier attempt may already have reached WorkOS',
        ),
      };
    }
    // Nothing was sent yet, so what we hold now decides whether to send it.
    if (user.status !== 'active' || context.status !== 'pending') {
      await deps.failSettled(
        renewed,
        ownerToken,
        'RECOVERY_RESOURCE_INCOMPATIBLE',
      );
      return { operationId: operation.id, outcome: 'failed' };
    }
    current = await deps.beginProviderWrite(current, ownerToken, at);
    current = await deps.renewBeforeProviderCall(current, ownerToken);
    try {
      externalInvitation = await deps.externalAuth.acceptInvitation(
        context.externalAuthId,
      );
    } catch (error) {
      if (
        !(error instanceof ExternalAuthAdapterError) ||
        error.kind !== 'contract_mismatch'
      ) {
        throw error;
      }
      await deps.reschedule(current, ownerToken, DEFAULT_RETRY_MS);
      return {
        operationId: operation.id,
        outcome: 'operator_required',
        error: new RecoveryNeedsOperatorError(
          'Recovering an invitation acceptance failed: WorkOS may have accepted it, but its answer could not be read',
          { cause: error },
        ),
      };
    }
  }
  if (
    externalInvitation.status !== 'accepted' ||
    externalInvitation.acceptedExternalUserId !== user.externalUserId
  ) {
    await deps.reschedule(current, ownerToken, DEFAULT_RETRY_MS);
    return {
      operationId: operation.id,
      outcome: 'operator_required',
      error: new RecoveryNeedsOperatorError(
        'Recovering an invitation acceptance failed: WorkOS does not show the invitation accepted by the invited person',
      ),
    };
  }
  current = await deps.renewBeforeProviderCall(current, ownerToken);
  const laterDecide = async (executor: DatabaseExecutor) =>
    laterInvitationsDecide(
      await listLaterInvitations(executor, {
        orgId: context.orgId,
        invitationId: context.invitationId,
      }),
      role,
    );
  // A membership changed since the acceptance began needs no evidence of the
  // provider's: it is not replaced.
  const decidedSince = membershipDecidedSince(
    await findMembershipByUser(deps.database, { orgId: context.orgId, userId }),
    operation,
  );
  let externalMembership: ExternalAuthMembership | undefined;
  if (!decidedSince && (await laterDecide(deps.database)) === 'none') {
    let memberships: ExternalAuthMembership[];
    try {
      memberships = await deps.externalAuth.listMemberships({
        externalOrgId: context.externalOrgId,
        externalUserId: user.externalUserId,
        statuses: ['active', 'inactive', 'pending'],
      });
    } catch (error) {
      // The invitation is accepted by now, so a refusal here must not fail the
      // operation as one that never took effect. Anything passing is retried.
      if (
        !(error instanceof ExternalAuthAdapterError) ||
        !refusesForGood(error)
      ) {
        throw error;
      }
      await deps.reschedule(current, ownerToken, DEFAULT_RETRY_MS);
      return {
        operationId: operation.id,
        outcome: 'operator_required',
        error: new RecoveryNeedsOperatorError(
          'Recovering an invitation acceptance failed: WorkOS accepted it, but its membership could not be read',
          { cause: error },
        ),
      };
    }
    [externalMembership] = memberships;
    if (
      memberships.length !== 1 ||
      !externalMembership ||
      externalMembership.externalOrgId !== context.externalOrgId ||
      externalMembership.externalUserId !== user.externalUserId ||
      externalMembership.role !== role ||
      externalMembership.status !== 'active'
    ) {
      await deps.reschedule(current, ownerToken, DEFAULT_RETRY_MS);
      return {
        operationId: operation.id,
        outcome: 'operator_required',
        error: new RecoveryNeedsOperatorError(
          `Recovering an invitation acceptance failed: WorkOS holds ${String(memberships.length)} memberships for the person, not one active membership with the invited role`,
        ),
      };
    }
  }
  const settled = await deps.database.transaction().execute(async (tx) => {
    // Not required to be active: the provider has already let them in.
    await lockUser(tx, userId);
    const organization = await lockActiveOrganization(tx, context.orgId);
    if (!organization) throw new AuthSyncLeaseLostError();
    const membership = await lockMembershipByUser(tx, {
      orgId: context.orgId,
      userId,
    });
    const decided = membershipDecidedSince(membership, operation);
    const invitation = await lockInvitation(tx, {
      orgId: context.orgId,
      invitationId: context.invitationId,
    });
    if (!invitation) throw new AuthSyncLeaseLostError();
    // Removed, or left since: the older acceptance yields.
    if (decided && membership.status !== 'active') return 'replaced' as const;
    const later = await laterDecide(tx);
    if (later !== 'none') return later;
    // What decided it when this began no longer does: read it all again.
    if (!decided && !externalMembership) return 'wait' as const;
    const accepted = await finalizeInvitationAcceptance(tx, {
      invitationId: invitation.id,
      lifecycle: buildStatusChange({
        status: 'accepted',
        changedBy: userId,
        now: at,
      }),
    });
    if (!accepted) throw new AuthSyncLeaseLostError();
    const joined =
      decided || !externalMembership
        ? membership
        : await upsertAcceptedMembership(tx, {
            externalAuthId: externalMembership.externalAuthId,
            orgId: context.orgId,
            userId,
            role,
            now: at,
            lifecycle: buildStatusChange({
              status: 'active',
              changedBy: userId,
              now: at,
            }),
          });
    if (!joined) throw new AuthSyncLeaseLostError();
    await deps.operations.markSucceeded(tx, {
      operationId: current.id,
      leaseToken: ownerToken,
      changedBy: userId,
      now: at,
    });
    await deps.audits.append(tx, {
      orgId: context.orgId,
      attribution: recoveryAttribution(operation),
      action: 'invitation.accept_recovered',
      resourceType: 'invitation',
      resourceId: invitation.id,
      metadata: { membershipId: joined.id },
      correlationId: operation.id,
    });
    return 'joined' as const;
  });
  if (settled === 'wait') {
    await deps.reschedule(current, ownerToken, DEFAULT_RETRY_MS);
    return { operationId: operation.id, outcome: 'rescheduled' };
  }
  if (settled === 'operator') {
    await deps.reschedule(current, ownerToken, DEFAULT_RETRY_MS);
    return {
      operationId: operation.id,
      outcome: 'operator_required',
      error: new RecoveryNeedsOperatorError(
        'Recovering an invitation acceptance failed: the person was invited again with another role, and that invitation was refused',
      ),
    };
  }
  if (settled === 'replaced') {
    await deps.failSettled(current, ownerToken, 'RECOVERY_ACCEPTANCE_REPLACED');
    return { operationId: operation.id, outcome: 'failed' };
  }
  return { operationId: operation.id, outcome: 'succeeded' };
}
