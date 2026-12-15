/**
 * Keeps the zustand auth store's `user` display fields in sync with the latest
 * profile data without risking a full session wipe.
 *
 * The sidebar reads user name/avatar from `useAuthStore` (zustand), not from
 * Catalyst Sync. Profile updates from SSE or mutations invalidate the
 * ['profile'] query, but that query has NO active observer unless the user is
 * on /profile — so invalidateQueries does nothing on every other page.
 *
 * This hook keeps the profile query alive (so SSE invalidations for
 * user_updated actually refetch on every page) and patches display fields
 * from cache updates. No /auth/me polling (audit F13).
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { profileQueryOptions } from './profileQuery';
import { useAuthStore } from '../stores/authStore';

export function useProfileSync() {
  const queryClient = useQueryClient();

  // Keep the profile query active on every page so SSE invalidations refetch
  // instead of only working while /profile is mounted (F13).
  useQuery(profileQueryOptions);

  useEffect(() => {
    // ── React to ['profile'] query cache changes (instant when on /profile) ──
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event?.type !== 'updated') return;
      const query = event.query;
      if (!Array.isArray(query.queryKey) || query.queryKey[0] !== 'profile') return;

      const profileData = query.state.data as Record<string, unknown> | undefined;
      if (!profileData) return;

      syncDisplayFieldsToStore(profileData);
    });

    return unsubscribe;
  }, [queryClient]);
}

function syncDisplayFieldsToStore(profileData: Record<string, unknown>) {
  const store = useAuthStore.getState();
  const currentUser = store.user;
  if (!currentUser) return;

  const firstName =
    (profileData as { firstName?: string }).firstName ?? currentUser.firstName;
  const lastName =
    (profileData as { lastName?: string }).lastName ?? currentUser.lastName;
  const username =
    (profileData as { username?: string }).username ?? currentUser.username;
  const image = (profileData as { image?: string }).image ?? currentUser.image;

  if (
    firstName !== currentUser.firstName ||
    lastName !== currentUser.lastName ||
    username !== currentUser.username ||
    image !== currentUser.image
  ) {
    // Patch display fields only — preserve permissions/role/id.
    store.setUser({
      ...currentUser,
      firstName,
      lastName,
      username,
      image,
    });
  }
}
