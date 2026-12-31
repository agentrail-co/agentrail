'use client';
import { useRef, useState } from 'react';
import {
  useAcceptInvitationMutation,
  type InvitationToAccept,
} from '../../api/invitations/mutations';
import { ApiError } from '../../api/errors';
import { useOrganizationTransition } from '../../lib/auth/use-organization-transition';
import { blockSession } from '../../lib/auth/session-events';
import { routes } from '../../lib/routes';

// The identity provider refused it for good. A 5xx otherwise leaves the outcome
// unknown, and checking this one would only be refused again.
function isRejected(error: unknown) {
  return error instanceof ApiError && error.code === 'UPSTREAM_REJECTED';
}

export function useAcceptInvitation() {
  const command = useAcceptInvitationMutation();
  const transition = useOrganizationTransition();
  const submitting = useRef(false);
  const [opening, setOpening] = useState(false);
  async function accept(invitation: InvitationToAccept) {
    if (submitting.current) return;
    submitting.current = true;
    const result = await command.submit(invitation);
    if (!result) {
      submitting.current = false;
      return;
    }
    setOpening(true);
    if (result.data) {
      await transition.switchTo(
        result.data.context.organization.id,
        routes.completeInvitation,
      );
    } else {
      blockSession();
      window.location.replace(routes.resolveAcceptedInvitation);
    }
  }
  return {
    command: {
      ...command,
      uncertain: command.uncertain && !isRejected(command.error),
    },
    pending: command.busy || opening || transition.pending,
    accept,
  };
}
