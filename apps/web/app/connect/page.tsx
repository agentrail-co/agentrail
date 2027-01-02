import type { Metadata } from 'next';
import { withSession } from '@edition/auth-adapter';
import { PagePanel } from '@agentrail/ui/components/page-panel';
import { EntryLayout } from '../../components/layout/entry-layout';
import { connectCopy as copy } from '../../features/connect/copy';
import { connectRequestIdSchema } from '../../features/connect/return.server';
import { ConnectScreen } from '../../features/connect/screen';
import { ConnectSignInPanel } from '../../features/connect/sign-in-panel';
import { authIsConfigured } from '@edition/auth-config.server';

export const metadata: Metadata = {
  title: copy.pageTitle,
  robots: { index: false },
};

/**
 * The sign-in server sends a browser here with the pending sign-in's id
 * (`/connect?request=…`). Someone signed out signs in or signs up first, and
 * comes back through `/connect/resume`.
 */
export default async function ConnectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const request = connectRequestIdSchema.safeParse(
    (await searchParams).request,
  );
  if (!request.success || !authIsConfigured())
    return (
      <EntryLayout>
        <PagePanel
          title={copy.incompleteTitle}
          description={copy.incompleteDescription}
        />
      </EntryLayout>
    );
  if (!(await withSession()).user)
    return (
      <EntryLayout>
        <ConnectSignInPanel uid={request.data} />
      </EntryLayout>
    );
  return (
    <EntryLayout>
      <ConnectScreen uid={request.data} />
    </EntryLayout>
  );
}
