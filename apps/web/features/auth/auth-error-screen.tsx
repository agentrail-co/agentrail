'use client';

import { useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { unstable_rethrow } from 'next/navigation';
import { Button } from '@agentrail/ui/components/button';
import { reauthenticate } from '../../lib/auth/actions';
import { AuthAlert, AuthHeading } from './auth-fields';
import { authCopy } from './copy';

/**
 * Unlike `ReauthenticateButton`, this keeps a session the browser still holds:
 * a tab whose session changed in another tab lands here too, and that session
 * can be a good one.
 */
function useReauthenticate() {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  async function start() {
    setPending(true);
    setFailed(false);
    try {
      const url = await reauthenticate();
      if (!url) {
        setPending(false);
        setFailed(true);
        return;
      }
      window.location.assign(url);
    } catch (error) {
      unstable_rethrow(error);
      // Any failure, a defect included, offers the button again; the browser's
      // own error reporting still sees it.
      setPending(false);
      setFailed(true);
      reportError(error);
    }
  }
  return { pending, failed, start };
}

export function AuthErrorScreen() {
  const { pending, failed, start } = useReauthenticate();
  return (
    <div className="flex flex-col gap-8">
      <AuthHeading
        title={authCopy.error.title}
        description={authCopy.error.description}
      />
      <div className="flex flex-col gap-5">
        <Button
          type="button"
          size="xl"
          disabled={pending}
          onClick={() => void start()}
          className={`w-full font-[family-name:var(--font-chakra-petch)] text-[13px] font-medium tracking-[1.04px] ${pending ? '' : 'uppercase'}`}
        >
          {pending ? (
            authCopy.loading
          ) : (
            <>
              {authCopy.login.action}
              <ArrowRight aria-hidden="true" />
            </>
          )}
        </Button>
        {failed ? <AuthAlert>{authCopy.error.description}</AuthAlert> : null}
      </div>
    </div>
  );
}
