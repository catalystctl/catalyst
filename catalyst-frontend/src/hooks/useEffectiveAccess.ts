import { useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import { rbacApi } from '@/services/api/rbac';
import { useAuthStore } from '@/stores/authStore';
import {
  effectivePermissionAllowed,
  type EffectivePermissionCheckOptions,
} from '@/utils/effectivePermissions';

/** Current user's target-aware access document and synchronous UI gate. */
export function useEffectiveAccess() {
  const userId = useAuthStore((state) => state.user?.id);
  const legacyPermissions = useAuthStore((state) => state.user?.permissions);
  const query = useQuery({
    queryKey: ['rbac-effective-access', userId],
    queryFn: () => rbacApi.getEffectiveAccess(),
    enabled: Boolean(userId),
    staleTime: 30_000,
    retry: false,
  });

  const check = useCallback(
    (required: readonly string[] | undefined, options?: EffectivePermissionCheckOptions) =>
      effectivePermissionAllowed(query.data, legacyPermissions, required, {
        ...options,
        legacyFallback: query.isPending,
      }),
    [query.data, query.isPending, legacyPermissions],
  );

  return { ...query, check };
}
