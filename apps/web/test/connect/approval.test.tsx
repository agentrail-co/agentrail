// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { ConnectRequest } from '@agentrail/contracts';
import { connectCopy as copy } from '../../features/connect/copy';
import { ConnectScreen } from '../../features/connect/screen';

vi.mock('@agentrail/web-auth', () => ({
  useSession: () => ({ user: { id: 'user' } }),
}));
vi.mock('../../lib/auth/use-api', () => ({ useApi: () => api }));
vi.mock('../../lib/auth/actions', () => ({ reauthenticate: vi.fn() }));
vi.mock('../../features/connect/actions', () => ({
  connectChangeAccount: vi.fn(),
  connectSetUp: vi.fn(),
}));

let request: ConnectRequest;

// The API as the screen reaches it: who is signed in, and what the app asked.
function api<T>(path: string, schema: z.ZodType<T>) {
  return Promise.resolve(
    schema.parse(
      path === '/v1/auth/bootstrap'
        ? {
            userId: '22222222-2222-4222-8222-222222222222',
            email: 'a@example.com',
            canCreateOrganization: false,
            inviteCodeRequired: false,
            inviteCodesEnabled: false,
            pendingInvitationCount: 0,
          }
        : request,
    ),
  );
}

let root: Root;
let container: HTMLDivElement;

async function renderRequest(app: ConnectRequest['app'], userCode?: string) {
  request = {
    app,
    server: 'full',
    userCode: userCode ?? null,
    expiresAt: '2026-12-01T10:00:00.000Z',
    organizations: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Acme',
        agentAccess: true,
      },
    ],
  };
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ConnectScreen uid="pending" />
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
  await vi.waitFor(() => {
    expect(container.textContent).toContain(copy.organization);
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// Fails if someone puts the name back in the heading's own text, where
// right-to-left characters in it would reorder the words around it.
it('keeps a name apart from the words around it', async () => {
  const name = '\u202eelpmaxE';
  await renderRequest({ name, returnHost: 'agent.example.com' });

  expect(container.querySelector('h1 bdi')?.textContent).toBe(name);
});

// Fails if someone titles an app that registered itself as if Agentrail knew
// its name, drops the line that says it does not or the address it returns
// to, stops saying that address is on the person's own computer, or says any
// of that of the CLI's own sign-in, which returns nowhere and has a code.
it.each([
  {
    from: 'a site',
    app: { name: 'Agentrail CLI', returnHost: 'agent.example.com' },
    heading: 'Connect an app calling itself Agentrail CLI',
    unchecked: true,
    onThisComputer: false,
  },
  {
    from: 'an app on this computer',
    app: { name: 'Example Editor', returnHost: '127.0.0.1:8765' },
    heading: 'Connect an app calling itself Example Editor',
    unchecked: true,
    onThisComputer: true,
  },
  {
    from: "the CLI's sign-in",
    app: { name: 'Agentrail CLI', returnHost: null },
    userCode: 'BCDF-GHJK',
    heading: 'Connect Agentrail CLI',
    unchecked: false,
    onThisComputer: false,
  },
])(
  'says who chose the name of $from, and where it returns to',
  async ({ app, userCode, heading, unchecked, onThisComputer }) => {
    await renderRequest(app, userCode);

    const text = container.textContent;
    expect(container.querySelector('h1')?.textContent).toBe(heading);
    expect(text.includes(copy.nameUnchecked)).toBe(unchecked);
    expect(text.includes(copy.returnsTo)).toBe(app.returnHost !== null);
    if (app.returnHost !== null) expect(text).toContain(app.returnHost);
    expect(text.includes(copy.returnsToThisComputer)).toBe(onThisComputer);
  },
);
