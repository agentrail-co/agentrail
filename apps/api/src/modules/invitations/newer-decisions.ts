import type { InvitationStatus } from '@agentrail/db';

/**
 * Whether the membership changed after an acceptance began: the person joined
 * by another invitation, was removed or left. That decision is the newer one,
 * so finishing the acceptance must not replace it.
 */
export function membershipDecidedSince<T extends { status_changed_at: Date }>(
  membership: T | undefined,
  acceptance: { readonly createdAt: Date },
): membership is T {
  return (
    membership !== undefined &&
    membership.status_changed_at > acceptance.createdAt
  );
}

export interface LaterInvitation {
  readonly status: InvitationStatus;
  readonly role: string;
  readonly revokedBySupport: boolean;
}

/**
 * What the later invitations of the same person decide about an unfinished
 * acceptance:
 *
 * - `replaced`: one was sent, or support revoked it, so the acceptance yields;
 * - `wait`: one is still being sent, which settles whether it replaces it;
 * - `operator`: one with another role was refused. The provider may refuse it
 *   because of this very acceptance, so the role is a person's to choose;
 * - `none`: there is none, or the same role was refused.
 */
export function laterInvitationsDecide(
  later: readonly LaterInvitation[],
  role: string,
): 'none' | 'wait' | 'operator' | 'replaced' {
  if (
    later.some(
      ({ status, revokedBySupport }) =>
        revokedBySupport || (status !== 'failed' && status !== 'issuing'),
    )
  ) {
    return 'replaced';
  }
  if (later.some(({ status }) => status === 'issuing')) return 'wait';
  return later.some((invitation) => invitation.role !== role)
    ? 'operator'
    : 'none';
}
