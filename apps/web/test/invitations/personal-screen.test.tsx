// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  QueryClient,
  QueryClientProvider,
  notifyManager,
} from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Api } from '../../api/client';
import { ApiError } from '../../api/errors';
import { commandCopy } from '../../copy/command';
import { invitationCopy as copy } from '../../features/invitations/copy';
import { PersonalInvitationsScreen } from '../../features/invitations/personal-screen';
import { routes } from '../../lib/routes';

vi.mock('@agentrail/web-auth', () => ({
  useSession: () => ({ user: { id: 'invitee' } }),
}));
vi.mock('../../lib/auth/actions', () => ({ reauthenticate: vi.fn() }));
vi.mock('../../api/context/queries', () => ({
  useIdentity: () => ({
    data: { email: 'invitee@example.com' },
    isPending: false,
    isError: false,
  }),
}));
const switchTo = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('../../lib/auth/use-organization-transition', () => ({
  useOrganizationTransition: () => ({ switchTo, pending: false }),
}));
const api = vi.hoisted(() => vi.fn<Api>());
vi.mock('../../lib/auth/use-api', () => ({ useApi: () => api }));

const orgId = '11111111-1111-4111-8111-111111111111';
const invitationId = '22222222-2222-4222-8222-222222222222';
const operationId = '33333333-3333-4333-8333-333333333333';
const userId = '44444444-4444-4444-8444-444444444444';
const workspaceId = '55555555-5555-4555-8555-555555555555';
const organization = { id: orgId, name: 'Example Labs' };
const invitation = {
  id: invitationId,
  orgId,
  email: 'invitee@example.com',
  role: 'member',
  status: 'pending',
  expiresAt: '2027-01-14T00:00:00.000Z',
};
const workspace = {
  id: workspaceId,
  orgId,
  name: 'Example Labs',
  websiteUrl: 'https://example.com',
  normalizedDomain: 'example.com',
};
const acceptance = {
  invitation: { ...invitation, status: 'accepted' },
  membership: {
    id: operationId,
    orgId,
    userId,
    email: 'invitee@example.com',
    role: 'member',
    status: 'active',
    createdAt: '2026-12-31T00:00:00.000Z',
  },
  context: {
    organization,
    role: 'member',
    journeyAlertEmails: false,
    capabilities: [],
    workspace,
    workspaces: { items: [workspace], nextCursor: null },
  },
  authSync: 'converged',
  operationId,
};

let root: Root;
let container: HTMLDivElement;
let cache: QueryClient;
let open: boolean;
let accept: () => Promise<unknown>;

const accepts = () =>
  api.mock.calls.filter(
    ([path]) => path === `/v1/invitations/${invitationId}/accept`,
  );
const button = (label: string) =>
  [...container.querySelectorAll('button')].find(
    (element) => element.textContent === label,
  );
// The row itself, not its button: that stops saying Accept once pressed.
const rowGone = () =>
  vi.waitFor(() =>
    expect(container.textContent).not.toContain(organization.name),
  );
async function press(label: string) {
  await vi.waitFor(() => expect(button(label)).toBeDefined());
  await act(async () => {
    button(label)?.click();
    await Promise.resolve();
  });
}

beforeEach(async () => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  notifyManager.setScheduler(queueMicrotask);
  open = true;
  api.mockImplementation((path: string) =>
    path === '/v1/invitations/pending'
      ? Promise.resolve({
          items: open ? [{ ...invitation, organization }] : [],
          nextCursor: null,
        })
      : accept(),
  );
  container = document.createElement('div');
  document.body.append(container);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={cache}>
        <PersonalInvitationsScreen presentation="page" />
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(button(copy.acceptAction)).toBeDefined());
});
afterEach(() => {
  act(() => root.unmount());
  cache.clear();
  container.remove();
  sessionStorage.clear();
  api.mockReset();
  switchTo.mockClear();
  notifyManager.setScheduler((callback) => setTimeout(callback, 0));
});

// Fails if someone drops the lock on a running acceptance, or stops opening
// the organization that was joined.
it('accepts once on a double press and opens the joined organization', async () => {
  let answer: (value: unknown) => void = () => {};
  accept = () => new Promise((resolve) => (answer = resolve));
  await act(async () => {
    const pressed = button(copy.acceptAction);
    pressed?.click();
    pressed?.click();
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(accepts()).toHaveLength(1));
  expect(button(commandCopy.processing)?.disabled).toBe(true);
  expect(button(copy.decline)?.disabled).toBe(true);
  await act(async () => {
    answer(acceptance);
    await Promise.resolve();
  });
  await vi.waitFor(() =>
    expect(switchTo).toHaveBeenCalledWith(orgId, routes.completeInvitation),
  );
  expect(accepts()).toHaveLength(1);
});

// Fails if someone stops refreshing the list after a refusal, or replaces the
// API's reason with our own text.
it('shows why a revoked invitation was refused and drops its row', async () => {
  const reason = 'This invitation can no longer be accepted.';
  accept = () => {
    open = false;
    return Promise.reject(new ApiError(409, 'CONFLICT', reason));
  };
  await press(copy.acceptAction);
  await rowGone();
  expect(container.textContent).toContain(reason);
  expect(container.textContent).toContain(copy.personalEmpty);
  expect(switchTo).not.toHaveBeenCalled();
});

// Fails if someone treats the provider's final refusal as an unknown outcome:
// checking it is refused again, so every row would stay locked.
it('unlocks the list when the provider rejects an acceptance', async () => {
  const reason = 'This invitation could not be accepted.';
  accept = () => Promise.reject(new ApiError(502, 'UPSTREAM_REJECTED', reason));
  await press(copy.acceptAction);
  await vi.waitFor(() => expect(container.textContent).toContain(reason));
  expect(button(commandCopy.check)).toBeUndefined();
  expect(button(copy.decline)?.disabled).toBe(false);
});

// Fails if someone moves the check into the row, which a lost answer to a
// successful acceptance removes.
it('can still confirm an acceptance whose answer was lost', async () => {
  accept = () => {
    open = false;
    return Promise.reject(new ApiError(0, 'NETWORK', 'No connection.'));
  };
  await press(copy.acceptAction);
  await rowGone();
  accept = () => Promise.resolve(acceptance);
  await press(commandCopy.check);
  await vi.waitFor(() => expect(switchTo).toHaveBeenCalledTimes(1));
  const keys = accepts().map(([, , options]) => options?.idempotencyKey);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[0]).toBe(keys[1]);
});
