'use client';
import { useTransition } from 'react';
import { Button } from '@agentrail/ui/components/button';
import { signOutFromBrowser } from '../../lib/auth/sign-out';
import { authCopy } from './copy';

/**
 * Offered where the API refused the session. Its cookie can still be in this
 * browser, and the sign-in page sends anyone with one back into the product,
 * to be refused again: the session ends first.
 */
export function ReauthenticateButton() {
  const [pending, startTransition] = useTransition();
  return (
    <Button
      size="sm"
      type="button"
      variant="primary"
      disabled={pending}
      onClick={() => startTransition(signOutFromBrowser)}
    >
      {pending ? authCopy.loading : authCopy.login.action}
    </Button>
  );
}
