'use client';
import { useRef, useState, type RefObject } from 'react';
import type { PendingInvitationListResponse } from '@agentrail/contracts';
import { hasBlockingQueryError } from '../../api/query-state';
import Link from 'next/link';
import { Button } from '@agentrail/ui/components/button';
import {
  Table,
  TableHeader,
  TableHead,
  TableBody,
  TableRow,
  TableCell,
  TableFooter,
} from '@agentrail/ui/components/table';
import { Skeleton } from '@agentrail/ui/components/skeleton';
import { PagePanel } from '@agentrail/ui/components/page-panel';
import { CommandFeedback } from '../../components/feedback/command-feedback';
import { RequestError } from '../../components/feedback/request-error';
import { PageHeader } from '../../components/layout/page-header';
import { routes } from '../../lib/routes';
import { usePersonalInvitations } from '../../api/invitations/queries';
import { commandCopy } from '../../copy/command';
import { InvitationAction } from './invitation-action';
import { useAcceptInvitation } from './use-accept-invitation';
import { invitationCopy as copy } from './copy';
import { readFailure } from '../../lib/api-error-message';

type IncomingInvitation = PendingInvitationListResponse['items'][number];

type InvitationQueries = ReturnType<typeof usePersonalInvitations>;
type InvitationsView = ReturnType<typeof invitationsView>;

function invitationsView({ query, identity }: InvitationQueries) {
  const blocked =
    hasBlockingQueryError(identity) || hasBlockingQueryError(query);
  const invitations = blocked
    ? []
    : (query.data?.pages.flatMap((page) => page.items) ?? []);
  const pending = !blocked && (identity.isPending || query.isPending);
  const listed = invitations.length > 0;
  return {
    blocked,
    invitations,
    pending,
    listed,
    empty: !listed && !pending && !blocked,
  };
}

// `page` renders inside the product shell for someone in an organization;
// `panel` is the entry frame for someone who belongs to none yet.
export function PersonalInvitationsScreen({
  presentation,
}: {
  presentation: 'page' | 'panel';
}) {
  const queries = usePersonalInvitations();
  const heading = useRef<HTMLHeadingElement>(null);
  const view = invitationsView(queries);
  const body = (
    <InvitationsBody
      queries={queries}
      view={view}
      inShell={presentation === 'page'}
      heading={heading}
    />
  );
  if (presentation === 'page')
    return (
      <div className="flex flex-col gap-4">
        <PageHeader
          title={copy.personalTitle}
          description={
            view.empty ? copy.personalEmpty : copy.personalDescription
          }
          headingRef={heading}
        />
        {body}
      </div>
    );
  return (
    <PagePanel
      title={copy.personalTitle}
      {...panelDescription(view)}
      headingRef={heading}
      width={view.listed ? 'content' : 'form'}
      {...(view.listed
        ? {
            footer: (
              <Button size="sm" asChild variant="secondary">
                <Link href={routes.home}>{copy.checkAccess}</Link>
              </Button>
            ),
          }
        : {})}
    >
      {body}
    </PagePanel>
  );
}

function panelDescription(view: InvitationsView) {
  if (view.listed) return { description: copy.personalDescription };
  return view.empty ? { description: copy.personalEmpty } : {};
}

function InvitationsBody({
  queries: { query, identity },
  view,
  inShell,
  heading,
}: {
  queries: InvitationQueries;
  view: InvitationsView;
  inShell: boolean;
  heading: RefObject<HTMLHeadingElement | null>;
}) {
  const [selected, setSelected] = useState<IncomingInvitation>();
  const [open, setOpen] = useState(false);
  const [accepting, setAccepting] = useState<IncomingInvitation>();
  const { command, pending, accept } = useAcceptInvitation();
  return (
    <>
      {identity.isError ? (
        <RequestError
          error={identity.error}
          retry={() => void identity.refetch()}
        />
      ) : null}
      {!hasBlockingQueryError(identity) && query.isError ? (
        <RequestError
          error={query.error}
          message={readFailure(query.error, copy.personalUnavailable)}
          retry={() => void query.refetch()}
        />
      ) : null}
      {view.pending ? (
        <div role="status" className="flex flex-col gap-3">
          <span className="sr-only">{copy.personalLoading}</span>
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : null}
      {/* Kept above the rows: a refresh can remove the row being accepted. */}
      {accepting ? (
        <AcceptanceFeedback
          command={command}
          pending={pending}
          check={() => void accept({ invitationId: accepting.id })}
        />
      ) : null}
      {/* Someone already inside the shell has access; the entry frame offers
          the way to it. */}
      {view.listed || inShell ? null : (
        <Button asChild className="w-full">
          <Link href={routes.home}>{copy.checkAccess}</Link>
        </Button>
      )}
      {view.listed ? (
        <PersonalInvitationList
          invitations={view.invitations}
          footer={
            query.hasNextPage ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void query.fetchNextPage()}
                // Another page asked for mid-refresh cancels the refresh.
                disabled={query.isFetching}
              >
                {copy.more}
              </Button>
            ) : undefined
          }
          acceptingId={pending ? accepting?.id : undefined}
          locked={pending || isRecovering(command)}
          accept={(invitation) => {
            setAccepting(invitation);
            // A refusal can remove the row, and the focus with it.
            void accept({ invitationId: invitation.id }).then(() =>
              heading.current?.focus(),
            );
          }}
          decline={(invitation) => {
            // An earlier refusal is not about this invitation.
            setAccepting(undefined);
            setSelected(invitation);
            setOpen(true);
          }}
        />
      ) : null}
      {selected ? (
        <InvitationAction
          key={selected.id}
          invitation={selected}
          action="decline"
          open={open}
          onOpenChange={setOpen}
          trigger={null}
          restoreFocus={() => {
            if (heading.current) heading.current.focus();
          }}
        />
      ) : null}
    </>
  );
}

type AcceptanceCommand = ReturnType<typeof useAcceptInvitation>['command'];

// Sent, but not yet known to have joined or been refused.
function isRecovering(command: AcceptanceCommand) {
  return Boolean(command.operation) || command.uncertain;
}

function AcceptanceFeedback({
  command,
  pending,
  check,
}: {
  command: AcceptanceCommand;
  pending: boolean;
  check: () => void;
}) {
  return (
    <CommandFeedback
      error={command.error}
      pending={pending || Boolean(command.operation)}
      pendingMessage={copy.acceptPending}
      uncertain={command.uncertain}
      uncertainMessage={copy.acceptUncertain}
    >
      {isRecovering(command) && !pending ? (
        <Button
          size="sm"
          variant="secondary"
          className="self-start"
          onClick={check}
        >
          {commandCopy.check}
        </Button>
      ) : null}
    </CommandFeedback>
  );
}

function PersonalInvitationList({
  invitations,
  acceptingId,
  locked,
  accept,
  decline,
  footer,
}: {
  footer: React.ReactNode;
  invitations: IncomingInvitation[];
  acceptingId: string | undefined;
  locked: boolean;
  accept: (invitation: IncomingInvitation) => void;
  decline: (invitation: IncomingInvitation) => void;
}) {
  return (
    <Table presentation="people">
      <TableHeader>
        <TableRow>
          <TableHead>{copy.organization}</TableHead>
          <TableHead>{copy.role}</TableHead>
          <TableHead>{copy.expires}</TableHead>
          <TableHead>
            <span className="sr-only">{copy.actions}</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {invitations.map((invitation) => (
          <TableRow key={invitation.id}>
            <TableCell className="max-w-sm whitespace-normal break-words font-medium">
              {invitation.organization.name}
            </TableCell>
            <TableCell>{copy[invitation.role]}</TableCell>
            <TableCell className="text-xs text-muted-foreground tabular-nums">
              {new Date(invitation.expiresAt).toLocaleDateString()}
            </TableCell>
            <TableCell>
              <div className="flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={copy.declineFrom(invitation.organization.name)}
                  disabled={locked}
                  onClick={() => decline(invitation)}
                >
                  {copy.decline}
                </Button>
                <Button
                  size="sm"
                  aria-label={copy.acceptFrom(invitation.organization.name)}
                  disabled={locked}
                  onClick={() => accept(invitation)}
                >
                  {invitation.id === acceptingId
                    ? commandCopy.processing
                    : copy.acceptAction}
                </Button>
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
      {footer ? (
        <TableFooter>
          <TableRow>
            <TableCell colSpan={4}>{footer}</TableCell>
          </TableRow>
        </TableFooter>
      ) : null}
    </Table>
  );
}
