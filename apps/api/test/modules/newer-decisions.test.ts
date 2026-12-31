import { describe, expect, it } from 'vitest';

import { laterInvitationsDecide } from '../../src/modules/invitations/newer-decisions.js';

const later = (
  status: 'pending' | 'revoked' | 'issuing' | 'failed',
  role: 'admin' | 'member' = 'admin',
  revokedBySupport = false,
) => ({ status, role, revokedBySupport });

// Each row fails if someone lets an older Admin acceptance win where a later
// invitation has decided otherwise, or gives up on one nothing has replaced.
describe('what later invitations decide about an Admin acceptance', () => {
  it.each([
    ['nothing was sent since', [], 'none'],
    ['the same role was refused', [later('failed')], 'none'],
    ['another role was refused', [later('failed', 'member')], 'operator'],
    [
      'support revoked the later one',
      [later('failed', 'admin', true)],
      'replaced',
    ],
    ['one is still being sent', [later('issuing')], 'wait'],
    ['one was sent', [later('pending', 'member')], 'replaced'],
    [
      'one was revoked before another was refused',
      [later('revoked'), later('failed')],
      'replaced',
    ],
  ] as const)('%s -> %s', (_case, invitations, decision) => {
    expect(laterInvitationsDecide(invitations, 'admin')).toBe(decision);
  });
});
