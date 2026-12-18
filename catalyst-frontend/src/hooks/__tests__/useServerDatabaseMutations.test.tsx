/**
 * Database removal is optimistic: the row leaves the cache before the API
 * resolves and comes back when the request fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const mocks = vi.hoisted(() => ({
  remove: vi.fn(),
  create: vi.fn(),
  rotatePassword: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../utils/notify', () => ({
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
}));
vi.mock('../../services/api/systemErrors', () => ({
  reportSystemError: vi.fn(),
}));
vi.mock('../../services/api/databases', () => ({
  databasesApi: {
    create: mocks.create,
    rotatePassword: mocks.rotatePassword,
    remove: mocks.remove,
  },
}));

import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import type { ServerDatabase } from '@/types/database';
import { useServerDatabaseMutations } from '../useServerDatabaseMutations';

const SERVER_ID = 'srv-1';

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const databases: ServerDatabase[] = [
  {
    id: 'db-1',
    name: 'alpha',
    username: 'u1',
    password: 'p1',
    host: 'db.local',
    port: 3306,
    hostId: 'host-1',
    hostName: 'Host 1',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'db-2',
    name: 'beta',
    username: 'u2',
    password: 'p2',
    host: 'db.local',
    port: 3306,
    hostId: 'host-1',
    hostName: 'Host 1',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

beforeEach(() => {
  mocks.remove.mockReset();
  mocks.create.mockReset();
  mocks.rotatePassword.mockReset();
  queryClient.setQueryData(qk.serverDatabases(SERVER_ID), databases);
});

afterEach(() => {
  queryClient.clear();
});

describe('useServerDatabaseMutations remove', () => {
  it('filters the database from the cache before the API resolves and restores on error', async () => {
    const pending = deferred();
    mocks.remove.mockReturnValue(pending.promise);
    const { result } = renderHook(
      () =>
        useServerDatabaseMutations(SERVER_ID, {
          hostId: 'host-1',
          name: 'gamma',
          onCreated: vi.fn(),
          onCredentials: vi.fn(),
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      },
    );

    act(() => result.current.remove.mutate('db-1'));

    await waitFor(() => {
      const cached = queryClient.getQueryData<ServerDatabase[]>(qk.serverDatabases(SERVER_ID));
      expect(cached?.map((database) => database.id)).toEqual(['db-2']);
    });

    await act(async () => {
      pending.reject(new Error('boom'));
    });

    await waitFor(() => {
      const cached = queryClient.getQueryData<ServerDatabase[]>(qk.serverDatabases(SERVER_ID));
      expect(cached?.map((database) => database.id)).toEqual(['db-1', 'db-2']);
    });
  });
});
