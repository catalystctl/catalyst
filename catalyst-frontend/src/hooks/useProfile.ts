import { useQuery } from '@tanstack/react-query';
import { profileApi } from '../services/api/profile';
import { qk } from '../lib/queryKeys';
import { useStreamAwareInterval } from './useStreamAwareInterval';
import { profileQueryOptions } from './profileQuery';

export function useProfile() {
  // P1-24: user_updated/permissions_updated arrive via SSE — poll only during
  // stream outages so the header/sidebar cannot freeze on stale identity data.
  const outagePoll = useStreamAwareInterval(60_000, ['/api/servers/all-servers/events']);
  return useQuery({ ...profileQueryOptions, refetchInterval: outagePoll, refetchIntervalInBackground: false });
}

export function useProfileSsoAccounts() {
  return useQuery({
    queryKey: qk.profileSsoAccounts(),
    queryFn: profileApi.listSsoAccounts,
    staleTime: 60_000,
  });
}

export function useSessions() {
  return useQuery({
    queryKey: qk.profileSessions(),
    queryFn: profileApi.listSessions,
    staleTime: 60_000,
  });
}

export function useAuditLog(limit = 50, page = 1) {
  return useQuery({
    queryKey: qk.profileAuditLog(limit, page),
    queryFn: () => profileApi.getAuditLog(limit, page),
    staleTime: 60_000,
  });
}

export function useProfileApiKeys() {
  return useQuery({
    queryKey: qk.profileApiKeys(),
    queryFn: profileApi.getApiKeys,
    staleTime: 60_000,
  });
}
