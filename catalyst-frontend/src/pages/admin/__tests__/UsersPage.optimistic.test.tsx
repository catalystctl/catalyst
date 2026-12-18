/**
 * UsersPage — optimistic admin-users cache updates.
 *
 * Every listed mutation must patch ALL cached ['admin-users', params] lists
 * (the key is parameterized by page/search) before the API resolves, restore
 * the snapshot on error, and invalidate on settle. The cached list shape is
 * AdminUsersResponse ({ users, pagination }); a bare array is tolerated
 * defensively because the SSE handler writes that shape too.
 *
 * `@tanstack/react-query` is mocked with a lifecycle runner (onMutate →
 * mutationFn → onSuccess/onError → onSettled) and `@/lib/queryClient` with a
 * functional fake cache that implements the same prefix matching TanStack
 * uses, so the tests assert real cache contents rather than mock calls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AdminUser, AdminUsersResponse } from '../../../types/admin';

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
 // Same semantics as TanStack's partialMatchKey for the array prefix case.
 const matches = (key: readonly unknown[], filter?: { queryKey?: readonly unknown[] }) => {
  if (!filter?.queryKey) return true;
  const fk = filter.queryKey;
  if (fk.length > key.length) return false;
  return fk.every((seg, i) => JSON.stringify(seg) === JSON.stringify(key[i]));
 };
 const client = {
  cancelQueries: vi.fn(async (_filter?: unknown) => {}),
  getQueriesData: vi.fn((filter?: { queryKey?: readonly unknown[] }) =>
   [...store.values()]
    .filter((entry) => matches(entry.key, filter))
    .map((entry) => [entry.key, entry.data] as [readonly unknown[], unknown]),
  ),
  setQueriesData: vi.fn(
   (filter: { queryKey?: readonly unknown[] }, updater: (prev: unknown) => unknown) => {
    for (const entry of store.values()) {
     if (!matches(entry.key, filter)) continue;
     const next = updater(entry.data);
     // TanStack bails when the updater returns undefined.
     if (next !== undefined) entry.data = next;
    }
   },
  ),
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
   client.getQueriesData.mockClear();
   client.setQueriesData.mockClear();
   client.getQueryData.mockClear();
   client.setQueryData.mockClear();
   client.invalidateQueries.mockClear();
  },
 };
 return {
  client,
  users: [] as AdminUser[],
  api: {
   createUser: vi.fn(),
   updateUser: vi.fn(),
   deleteUser: vi.fn(),
   banUser: vi.fn(),
   unbanUser: vi.fn(),
   wipePasskeys: vi.fn(),
   wipeTwoFactor: vi.fn(),
   enforceTwoFactor: vi.fn(),
   unlinkAccount: vi.fn(),
   verifyUserEmail: vi.fn(),
   getUserServers: vi.fn(),
  },
 };
});

vi.mock('react-i18next', () => ({
 useTranslation: () => ({
  t: (key: string, opts?: Record<string, unknown>) =>
   opts ? `${key}|${JSON.stringify(opts)}` : key,
  i18n: { language: 'en' },
 }),
 Trans: ({ children }: { children?: unknown }) => children,
}));

vi.mock('@tanstack/react-query', () => ({
 useQuery: () => ({ data: undefined, isLoading: false, isError: false, refetch: vi.fn() }),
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
}));

vi.mock('@tanstack/react-virtual', () => ({
 useVirtualizer: ({ count }: { count: number }) => ({
  getTotalSize: () => count * 58,
  getVirtualItems: () =>
   Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 58 })),
  measureElement: () => {},
 }),
}));

vi.mock('@/lib/queryClient', () => ({ queryClient: h.client }));

vi.mock('@/components/shared/LastUpdated', () => ({ default: () => null }));
vi.mock('@/components/shared/Pagination', () => ({ default: () => null }));
vi.mock('../../../components/servers/tabs/TabEmptyState', () => ({ default: () => null }));
vi.mock('../../../components/servers/tabs/TabErrorState', () => ({ default: () => null }));
vi.mock('../../../components/admin/NodeAssignmentsSelector', () => ({
 NodeAssignmentsSelector: () => null,
}));

// Stand-in that exposes the confirm action of whichever dialog is open.
vi.mock('@/components/shared/ConfirmDialog', () => ({
 default: ({
  open,
  onConfirm,
  confirmText,
 }: {
  open: boolean;
  onConfirm: () => void;
  confirmText: string;
 }) =>
  open ? (
   <button type="button" data-testid="confirm-dialog-confirm" onClick={onConfirm}>
    {confirmText}
   </button>
  ) : null,
}));

vi.mock('../../../hooks/useAdmin', () => ({
 useAdminUsers: () => ({
  data: {
   users: h.users,
   pagination: { page: 1, limit: 20, total: h.users.length, totalPages: 1 },
  },
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
 }),
 useAdminRoles: () => ({
  data: [{ id: 'role-1', name: 'administrator', permissions: ['*'], userCount: 1 }],
 }),
 useAdminServers: () => ({ data: { servers: [] } }),
}));

vi.mock('../../../services/api/admin', () => ({
 adminApi: {
  createUser: (...args: unknown[]) => h.api.createUser(...args),
  updateUser: (...args: unknown[]) => h.api.updateUser(...args),
  deleteUser: (...args: unknown[]) => h.api.deleteUser(...args),
  banUser: (...args: unknown[]) => h.api.banUser(...args),
  unbanUser: (...args: unknown[]) => h.api.unbanUser(...args),
  wipePasskeys: (...args: unknown[]) => h.api.wipePasskeys(...args),
  wipeTwoFactor: (...args: unknown[]) => h.api.wipeTwoFactor(...args),
  enforceTwoFactor: (...args: unknown[]) => h.api.enforceTwoFactor(...args),
  unlinkAccount: (...args: unknown[]) => h.api.unlinkAccount(...args),
  verifyUserEmail: (...args: unknown[]) => h.api.verifyUserEmail(...args),
  getUserServers: (...args: unknown[]) => h.api.getUserServers(...args),
 },
}));

vi.mock('../../../services/api/nodes', () => ({
 nodesApi: { assignNode: vi.fn(), assignWildcard: vi.fn() },
}));

vi.mock('../../../utils/notify', () => ({
 notifyError: vi.fn(),
 notifySuccess: vi.fn(),
}));

import { notifyError } from '../../../utils/notify';
import UsersPage from '../UsersPage';

function deferred<T = unknown>() {
 let resolve!: (value: T) => void;
 let reject!: (error: unknown) => void;
 const promise = new Promise<T>((res, rej) => {
  resolve = res;
  reject = rej;
 });
 return { promise, resolve, reject };
}

const user1: AdminUser = {
 id: 'user-1',
 email: 'ada@example.com',
 username: 'ada',
 emailVerified: false,
 banned: false,
 banReason: null,
 roles: [{ id: 'role-1', name: 'administrator' }],
 accounts: [{ id: 'acc-1', providerId: 'whmcs', accountId: 'whmcs-1' }],
 passkeys: [],
 twoFactor: [{ id: 'tf-1' }],
 twoFactorEnabled: true,
 createdAt: '2026-01-01T00:00:00.000Z',
 updatedAt: '2026-01-01T00:00:00.000Z',
};

const user2: AdminUser = {
 id: 'user-2',
 email: 'bob@example.com',
 username: 'bob',
 emailVerified: true,
 banned: false,
 roles: [],
 createdAt: '2026-01-01T00:00:00.000Z',
 updatedAt: '2026-01-01T00:00:00.000Z',
};

const listResponse = (users: AdminUser[], total = users.length): AdminUsersResponse => ({
 users,
 pagination: { page: 1, limit: 20, total, totalPages: 1 },
});

const KEY_A = ['admin-users', { page: 1, limit: 20 }];
const KEY_B = ['admin-users', { page: 2, limit: 20, search: 'a' }];

const getList = (key: readonly unknown[]) => h.client.getQueryData(key) as AdminUsersResponse;
const getArray = (key: readonly unknown[]) => h.client.getQueryData(key) as AdminUser[];

/** Open a row's "…" menu (Radix opens on pointerdown, not click). */
async function openRowMenu(rowIndex: number) {
 fireEvent.pointerDown(screen.getAllByTitle('users.more')[rowIndex], {
  button: 0,
  ctrlKey: false,
  pointerType: 'mouse',
 });
}

beforeEach(() => {
 h.client.reset();
 h.users = [user1, user2];
 for (const fn of Object.values(h.api)) fn.mockReset();
 h.api.getUserServers.mockResolvedValue([]);
 vi.mocked(notifyError).mockReset();
});

afterEach(cleanup);

describe('UsersPage optimistic admin-users updates', () => {
 it('patches the field across every cached admin-users key before the API resolves', async () => {
  // Two parameterized list keys plus a defensive bare-array cache and an
  // unrelated key that must stay untouched.
  h.client.seed(KEY_A, listResponse([{ ...user1 }, { ...user2 }], 2));
  h.client.seed(KEY_B, listResponse([{ ...user1 }], 1));
  h.client.seed(['admin-users'], [{ ...user1 }]);
  h.client.seed(['admin-roles'], { roles: [{ id: 'role-1', name: 'administrator' }] });

  const pending = deferred();
  h.api.verifyUserEmail.mockReturnValue(pending.promise);

  render(<UsersPage />);
  await openRowMenu(0);
  fireEvent.click(await screen.findByText('users.verifyEmailMenuItem'));

  // The cache is patched while the request is still in flight.
  await waitFor(() => {
   expect(getList(KEY_A).users[0].emailVerified).toBe(true);
  });
  expect(getList(KEY_B).users[0].emailVerified).toBe(true);
  expect(getArray(['admin-users'])[0].emailVerified).toBe(true);
  // Other fields and unrelated caches are untouched.
  expect(getList(KEY_A).users[1].emailVerified).toBe(true);
  expect(getList(KEY_A).users[0].username).toBe('ada');
  expect(h.client.getQueryData(['admin-roles'])).toEqual({
   roles: [{ id: 'role-1', name: 'administrator' }],
  });
  expect(h.client.cancelQueries).toHaveBeenCalledWith(
   expect.objectContaining({ queryKey: ['admin-users'] }),
  );

  pending.resolve({});
  await waitFor(() =>
   expect(h.client.invalidateQueries).toHaveBeenCalledWith(
    expect.objectContaining({ queryKey: ['admin-users'] }),
   ),
  );
 });

 it('removes a deleted user from every cached list and fixes the totals', async () => {
  h.client.seed(KEY_A, listResponse([{ ...user1 }, { ...user2 }], 2));
  h.client.seed(KEY_B, listResponse([{ ...user1 }], 1));

  const pending = deferred();
  h.api.deleteUser.mockReturnValue(pending.promise);

  render(<UsersPage />);
  await openRowMenu(0);
  fireEvent.click(await screen.findByText('common:actions.delete'));
  fireEvent.click(await screen.findByTestId('confirm-dialog-confirm'));

  await waitFor(() => {
   expect(getList(KEY_A).users.map((u) => u.id)).toEqual(['user-2']);
  });
  expect(getList(KEY_A).pagination.total).toBe(1);
  expect(getList(KEY_B).users).toEqual([]);
  expect(getList(KEY_B).pagination.total).toBe(0);

  pending.resolve({});
  await waitFor(() =>
   expect(h.client.invalidateQueries).toHaveBeenCalledWith(
    expect.objectContaining({ queryKey: ['admin-users'] }),
   ),
  );
 });

 it('restores the snapshot when the mutation fails', async () => {
  h.client.seed(KEY_A, listResponse([{ ...user1 }, { ...user2 }], 2));
  h.client.seed(KEY_B, listResponse([{ ...user1 }], 1));
  const before = h.client.snapshot();

  const pending = deferred();
  h.api.banUser.mockReturnValue(pending.promise);

  render(<UsersPage />);
  await openRowMenu(0);
  fireEvent.click(await screen.findByText('users.ban'));
  fireEvent.click(await screen.findByTestId('confirm-dialog-confirm'));

  // Optimistic ban lands first…
  await waitFor(() => {
   expect(getList(KEY_A).users[0].banned).toBe(true);
  });
  expect(getList(KEY_B).users[0].banned).toBe(true);

  // …and the failure rolls every list back to the exact snapshot.
  pending.reject(new Error('nope'));
  await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
  expect(h.client.snapshot()).toBe(before);
 });
});
