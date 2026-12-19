// @vitest-environment jsdom
import { act, useState } from 'react';
import { focusManager, useQueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contextKeys } from '../../api/context/keys';
import { useIdentity } from '../../api/context/queries';
import { getIdentity } from '../../api/context/requests';
import { button, prepareDom, render, settle } from '../support/render';

vi.mock('@agentrail/web-auth', () => ({
  useSession: () => ({
    user: { id: 'user_1', email: 'pat@example.com' },
    organizationId: undefined,
  }),
}));
vi.mock('../../lib/auth/use-api', () => ({
  useApi: () => ({}),
}));
vi.mock('../../api/context/requests', () => ({
  getIdentity: vi.fn(),
  getCurrentContext: vi.fn(),
  getOrganizations: vi.fn(),
}));

const mockedGetIdentity = vi.mocked(getIdentity);

const sampleIdentity = {
  userId: '01a28daf-7812-7f2d-849d-abe79579dbee',
  email: 'pat@example.com',
  canCreateOrganization: true,
  inviteCodeRequired: false,
  inviteCodesEnabled: false,
  pendingInvitationCount: 0,
};

function IdentityConsumer({ label }: { label: string }) {
  const identity = useIdentity();
  return <div data-testid={label}>{identity.data?.email ?? 'loading'}</div>;
}

function WaterfallHarness() {
  const [showSecond, setShowSecond] = useState(false);
  const queryClient = useQueryClient();
  return (
    <>
      <IdentityConsumer label="first" />
      <button type="button" onClick={() => setShowSecond(true)}>
        mount second
      </button>
      <button
        type="button"
        onClick={() =>
          void queryClient.invalidateQueries({ queryKey: contextKeys.identity })
        }
      >
        invalidate identity
      </button>
      {showSecond ? <IdentityConsumer label="second" /> : null}
    </>
  );
}

let unmount: (() => void) | undefined;

beforeEach(() => {
  prepareDom();
  vi.resetAllMocks();
  mockedGetIdentity.mockResolvedValue(sampleIdentity);
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
});

describe('useIdentity', () => {
  // Fails if useIdentity drops its staleTime or re-enables
  // refetchOnWindowFocus, causing waterfall mounts and tab switches during
  // signup/onboarding to re-fire POST /v1/auth/bootstrap and hit the 10/min
  // 429 rate limit.
  it('reuses cached identity across waterfall mounts and window focus, while refetching on explicit invalidation', async () => {
    const view = await render(<WaterfallHarness />);
    unmount = view.unmount;
    await settle();

    expect(
      view.container.querySelector('[data-testid="first"]')?.textContent,
    ).toBe('pat@example.com');
    expect(mockedGetIdentity).toHaveBeenCalledTimes(1);

    act(() => {
      button(view.container, 'mount second').click();
    });
    await settle();
    expect(
      view.container.querySelector('[data-testid="second"]')?.textContent,
    ).toBe('pat@example.com');
    expect(mockedGetIdentity).toHaveBeenCalledTimes(1);

    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    expect(mockedGetIdentity).toHaveBeenCalledTimes(1);

    act(() => {
      button(view.container, 'invalidate identity').click();
    });
    await settle();
    expect(mockedGetIdentity).toHaveBeenCalledTimes(2);
  });
});
