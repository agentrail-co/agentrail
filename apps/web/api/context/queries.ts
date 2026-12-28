'use client';
import { useSession } from '@agentrail/web-auth';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useApi } from '../../lib/auth/use-api';
import { contextKeys } from './keys';
import { getIdentity, getCurrentContext, getOrganizations } from './requests';
// Shared across the shell and onboarding waterfall while `/v1/auth/bootstrap`
// is limited to 10 calls per minute. Mutations that change bootstrap state
// invalidate `contextKeys.identity` or clear the cache explicitly, and
// `SessionBoundary` handles session changes on window focus.
const IDENTITY_STALE_MS = 60_000;

export function useIdentity() {
  const api = useApi();
  const { user } = useSession();
  return useQuery({
    queryKey: contextKeys.identityFor(user?.id),
    enabled: Boolean(user),
    queryFn: ({ signal }) => getIdentity(api, signal),
    staleTime: IDENTITY_STALE_MS,
    refetchOnWindowFocus: false,
  });
}
export function useCurrentContext() {
  const api = useApi();
  const { user, organizationId } = useSession();
  return useQuery({
    queryKey: contextKeys.currentFor(user?.id, organizationId),
    enabled: Boolean(user),
    queryFn: ({ signal }) => getCurrentContext(api, signal),
    refetchOnWindowFocus: 'always',
  });
}
export function useOrganizations() {
  const api = useApi();
  const { user } = useSession();
  return useInfiniteQuery({
    queryKey: contextKeys.organizationsFor(user?.id),
    enabled: Boolean(user),
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) =>
      getOrganizations(api, pageParam, signal),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}
