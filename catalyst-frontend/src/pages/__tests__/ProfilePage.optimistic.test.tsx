/**
 * ProfilePage — optimistic cache updates.
 *
 * The profile, passkey and session mutations must patch their query cache
 * before the API resolves, restore the snapshot on error, and invalidate on
 * settle. `@tanstack/react-query` is mocked with a lifecycle runner
 * (onMutate → mutationFn → onSuccess/onError → onSettled) and useQueryClient
 * with a functional fake cache, so the tests assert real cache contents.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';

type MockMutationOptions = {
 mutationFn: (...args: unknown[]) => unknown;
 onMutate?: (...args: unknown[]) => unknown;
 onSuccess?: (...args: unknown[]) => unknown;
 onError?: (...args: unknown[]) => unknown;
 onSettled?: (...args: unknown[]) => unknown;
};

type MutateOptions = {
 onSuccess?: (...args: unknown[]) => unknown;
 onError?: (...args: unknown[]) => unknown;
};

const h = vi.hoisted(() => {
 const store = new Map<string, { key: readonly unknown[]; data: unknown }>();
 const keyId = (key: readonly unknown[]) => JSON.stringify(key);
 const client = {
  cancelQueries: vi.fn(async (_filter?: unknown) => {}),
  getQueryData: vi.fn((key: readonly unknown[]) => store.get(keyId(key))?.data),
  setQueryData: vi.fn((key: readonly unknown[], updater: unknown) => {
   // TanStack applies functional updates and bails on undefined.
   const id = keyId(key);
   const existing = store.get(id);
   const data =
    typeof updater === 'function' ? (updater as (prev: unknown) => unknown)(existing?.data) : updater;
   if (data === undefined) return;
   if (existing) existing.data = data;
   else store.set(id, { key, data });
  }),
  invalidateQueries: vi.fn(async (_filter?: unknown) => {}),
  seed(key: readonly unknown[], data: unknown) {
   store.set(keyId(key), { key, data });
  },
  snapshot() {
   return JSON.stringify([...store.entries()]);
  },
  reset() {
   store.clear();
   client.cancelQueries.mockClear();
   client.getQueryData.mockClear();
   client.setQueryData.mockClear();
   client.invalidateQueries.mockClear();
  },
 };
 return {
  client,
  api: {
   updateProfile: vi.fn(),
   removeAvatar: vi.fn(),
   deletePasskey: vi.fn(),
   updatePasskey: vi.fn(),
   revokeSession: vi.fn(),
   revokeAllSessions: vi.fn(),
   listPasskeys: vi.fn(),
  },
  refetchPasskeys: vi.fn(),
 };
});

const profile = {
 id: 'user-1',
 username: 'toil',
 email: 'toil@example.com',
 emailVerified: true,
 twoFactorEnabled: false,
 hasPassword: true,
 firstName: 'Toil',
 lastName: 'Operator',
 image: 'https://cdn.example.com/avatar.png',
 createdAt: '2026-01-01T00:00:00.000Z',
};

type TestPasskey = { id: string; name: string; deviceType: string; createdAt: string };
type TestSession = {
 id: string;
 token: string;
 expiresAt: string;
 createdAt: string;
 updatedAt: string;
 ipAddress: string;
 userAgent: string;
};
type TestProfile = {
 username: string;
 email: string;
 image: string | null;
 firstName: string | null;
 lastName: string | null;
};

const passkeys: TestPasskey[] = [
 { id: 'pk-1', name: 'YubiKey', deviceType: 'USB', createdAt: '2026-01-02T00:00:00.000Z' },
 { id: 'pk-2', name: 'Phone', deviceType: 'platform', createdAt: '2026-01-03T00:00:00.000Z' },
];

const sessions: TestSession[] = [
 {
  id: 'sess-1',
  token: 'tok-1',
  expiresAt: '2026-02-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-20T00:00:00.000Z',
  ipAddress: '10.0.0.1',
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120',
 },
 {
  id: 'sess-2',
  token: 'tok-2',
  expiresAt: '2026-02-01T00:00:00.000Z',
  createdAt: '2026-01-05T00:00:00.000Z',
  updatedAt: '2026-01-21T00:00:00.000Z',
  ipAddress: '10.0.0.2',
  userAgent: 'Mozilla/5.0 (iPhone) Safari/17',
 },
];

vi.mock('react-i18next', () => ({
 useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
 Trans: ({ children }: { children?: unknown }) => children,
}));

vi.mock('@tanstack/react-query', () => ({
 useQuery: ({ queryKey }: { queryKey: unknown[] }) => ({
  data: queryKey?.[1] === 'passkeys' ? passkeys : [],
  isLoading: false,
  refetch: h.refetchPasskeys,
 }),
 useMutation: (options: MockMutationOptions) => ({
  isPending: false,
  variables: undefined,
  mutate: async (variables?: unknown, mutateOptions?: MutateOptions) => {
   const context = await options.onMutate?.(variables);
   try {
    const result = await options.mutationFn(variables);
    await options.onSuccess?.(result, variables, context);
    await mutateOptions?.onSuccess?.(result, variables, context);
   } catch (error) {
    await options.onError?.(error, variables, context);
    await mutateOptions?.onError?.(error, variables, context);
   } finally {
    await options.onSettled?.(undefined, undefined, variables, context);
   }
  },
 }),
 useQueryClient: () => h.client,
}));

vi.mock('@/lib/queryClient', () => ({ queryClient: h.client }));

vi.mock('../../hooks/useProfile', () => ({
 useProfile: () => ({ data: profile, isLoading: false, refetch: vi.fn() }),
 useProfileSsoAccounts: () => ({ data: [], refetch: vi.fn() }),
 useSessions: () => ({ data: sessions, isLoading: false, refetch: vi.fn() }),
 useAuditLog: () => ({ data: { logs: [] }, refetch: vi.fn() }),
 useProfileApiKeys: () => ({ data: [], refetch: vi.fn() }),
}));

vi.mock('../../stores/authStore', () => ({
 useAuthStore: Object.assign(
  (selector: (state: { user: { permissions: string[] } }) => unknown) =>
   selector({ user: { permissions: [] } }),
  { getState: () => ({ refresh: vi.fn() }) },
 ),
}));

vi.mock('../../stores/themeStore', () => ({
 useThemeStore: (selector: (state: { themeSettings: unknown }) => unknown) =>
  selector({ themeSettings: { authProviders: {} } }),
}));

vi.mock('../../services/api/profile', () => ({
 profileApi: {
  updateProfile: (...args: unknown[]) => h.api.updateProfile(...args),
  removeAvatar: (...args: unknown[]) => h.api.removeAvatar(...args),
  deletePasskey: (...args: unknown[]) => h.api.deletePasskey(...args),
  updatePasskey: (...args: unknown[]) => h.api.updatePasskey(...args),
  revokeSession: (...args: unknown[]) => h.api.revokeSession(...args),
  revokeAllSessions: (...args: unknown[]) => h.api.revokeAllSessions(...args),
  listPasskeys: (...args: unknown[]) => h.api.listPasskeys(...args),
 },
}));

vi.mock('../../utils/notify', () => ({
 notifyError: vi.fn(),
 notifySuccess: vi.fn(),
}));

import { notifyError } from '../../utils/notify';
import ProfilePage from '../ProfilePage';

function deferred<T = unknown>() {
 let resolve!: (value: T) => void;
 let reject!: (error: unknown) => void;
 const promise = new Promise<T>((res, rej) => {
  resolve = res;
  reject = rej;
 });
 return { promise, resolve, reject };
}

const PROFILE_KEY = ['profile'];
const PASSKEYS_KEY = ['profile', 'passkeys'];
const SESSIONS_KEY = ['profile-sessions'];

const getProfile = () => h.client.getQueryData(PROFILE_KEY) as TestProfile;
const getPasskeys = () => h.client.getQueryData(PASSKEYS_KEY) as TestPasskey[];
const getSessions = () => h.client.getQueryData(SESSIONS_KEY) as TestSession[];

function renderPage() {
 return render(
  <MemoryRouter>
   <ProfilePage />
  </MemoryRouter>,
 );
}

beforeEach(() => {
 h.client.reset();
 for (const fn of Object.values(h.api)) fn.mockReset();
 h.refetchPasskeys.mockReset().mockResolvedValue(undefined);
 vi.mocked(notifyError).mockReset();
});

afterEach(cleanup);

describe('ProfilePage optimistic updates', () => {
 it('patches the profile fields before the API resolves and restores on error', async () => {
  h.client.seed(PROFILE_KEY, { ...profile });
  const pending = deferred();
  h.api.updateProfile.mockReturnValue(pending.promise);

  renderPage();
  fireEvent.click(screen.getByRole('button', { name: 'common:actions.edit' }));
  fireEvent.change(screen.getByLabelText('account.username'), { target: { value: 'newname' } });
  fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

  await waitFor(() => {
   expect(getProfile().username).toBe('newname');
  });
  // Untouched fields survive the patch.
  expect(getProfile().email).toBe('toil@example.com');

  pending.reject(new Error('nope'));
  await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
  expect(getProfile().username).toBe('toil');
 });

 it('nulls the avatar image optimistically and restores it on error', async () => {
  h.client.seed(PROFILE_KEY, { ...profile });
  const pending = deferred();
  h.api.removeAvatar.mockReturnValue(pending.promise);

  renderPage();
  fireEvent.click(screen.getByRole('button', { name: 'account.removeAvatar' }));

  await waitFor(() => {
   expect(getProfile().image).toBeNull();
  });

  pending.reject(new Error('nope'));
  await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
  expect(getProfile().image).toBe(profile.image);
 });

 it('removes a deleted passkey from the passkeys cache before the API resolves', async () => {
  h.client.seed(PASSKEYS_KEY, passkeys.map((pk) => ({ ...pk })));
  const pending = deferred();
  h.api.deletePasskey.mockReturnValue(pending.promise);

  renderPage();
  fireEvent.click(screen.getAllByRole('button', { name: 'common:actions.delete' })[0]);

  await waitFor(() => {
   expect(getPasskeys().map((pk) => pk.id)).toEqual(['pk-2']);
  });

  pending.resolve({});
  await waitFor(() => expect(h.refetchPasskeys).toHaveBeenCalled());
 });

 it('renames a passkey in the cache before the API resolves', async () => {
  h.client.seed(PASSKEYS_KEY, passkeys.map((pk) => ({ ...pk })));
  const pending = deferred();
  h.api.updatePasskey.mockReturnValue(pending.promise);

  renderPage();
  fireEvent.click(screen.getAllByRole('button', { name: 'passkeys.rename' })[0]);
  fireEvent.change(screen.getByDisplayValue('YubiKey'), { target: { value: 'Backup key' } });
  fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

  await waitFor(() => {
   expect(getPasskeys()[0].name).toBe('Backup key');
  });
  expect(getPasskeys()[1].name).toBe('Phone');

  pending.resolve({});
  await waitFor(() => expect(h.refetchPasskeys).toHaveBeenCalled());
 });

 it('removes a revoked session from the sessions cache before the API resolves', async () => {
  h.client.seed(SESSIONS_KEY, sessions.map((s) => ({ ...s })));
  const pending = deferred();
  h.api.revokeSession.mockReturnValue(pending.promise);

  renderPage();
  fireEvent.click(screen.getAllByRole('button', { name: 'sessions.revoke' })[0]);

  await waitFor(() => {
   expect(getSessions().map((s) => s.id)).toEqual(['sess-2']);
  });

  pending.resolve({});
  await waitFor(() =>
   expect(h.client.invalidateQueries).toHaveBeenCalledWith(
    expect.objectContaining({ queryKey: ['profile-sessions'] }),
   ),
  );
 });

 it('leaves the sessions cache alone on revoke-all (the current session survives)', async () => {
  const seeded = sessions.map((s) => ({ ...s }));
  h.client.seed(SESSIONS_KEY, seeded);
  const before = h.client.snapshot();
  const pending = deferred();
  h.api.revokeAllSessions.mockReturnValue(pending.promise);

  renderPage();
  fireEvent.click(screen.getByRole('button', { name: 'sessions.signOutAll' }));

  await waitFor(() => expect(h.api.revokeAllSessions).toHaveBeenCalledTimes(1));
  expect(h.client.getQueryData(SESSIONS_KEY)).toEqual(seeded);

  pending.reject(new Error('nope'));
  await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
  expect(h.client.snapshot()).toBe(before);
 });
});
