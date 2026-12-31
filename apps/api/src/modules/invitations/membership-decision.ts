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
