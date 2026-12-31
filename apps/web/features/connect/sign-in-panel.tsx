import { Button } from '@agentrail/ui/components/button';
import { PagePanel } from '@agentrail/ui/components/page-panel';
import { authCopy } from '../auth/copy';
import { connectSignIn, connectSignUp } from './actions';
import { connectCopy as copy } from './copy';

/** An app's approval for someone signed out: both ways in come back to it. */
export function ConnectSignInPanel({ uid }: { uid: string }) {
  return (
    <PagePanel
      title={copy.pageTitle}
      description={copy.signInDescription}
      footer={
        <>
          <form action={connectSignUp.bind(null, uid)} className="mr-auto">
            <Button size="sm" variant="secondary">
              {authCopy.signup.action}
            </Button>
          </form>
          <form action={connectSignIn.bind(null, uid)}>
            <Button size="sm">{authCopy.login.action}</Button>
          </form>
        </>
      }
    />
  );
}
