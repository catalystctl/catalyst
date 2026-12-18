// @vitest-environment jsdom
/**
 * SftpConnectionInfo must schedule a single one-shot refetch of
 * qk.sftpConnectionInfo(serverId) and qk.sftpTokens(serverId) shortly after
 * the displayed token's expiresAt — so the panel flips to the expired state
 * without interval polling. The timer is cleared on expiry change/unmount.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { QueryClient } from '@/lib/queryClient';

vi.mock('../../services/api/systemErrors', () => ({ reportSystemError: vi.fn() }));

const mockGetSftpConnectionInfo = vi.fn();
const mockListSftpTokens = vi.fn();

vi.mock('../../services/api/servers', () => ({
  serversApi: {
    getSftpConnectionInfo: (...args: unknown[]) => mockGetSftpConnectionInfo(...args),
    listSftpTokens: (...args: unknown[]) => mockListSftpTokens(...args),
    rotateSftpToken: vi.fn(),
    revokeSftpToken: vi.fn(),
    createPermanentSftpToken: vi.fn(),
    revokeAllSftpTokens: vi.fn(),
  },
}));

vi.mock('@/i18n', () => ({
  default: { t: (key: string) => key },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../utils/notify', () => ({
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
}));

const { default: SftpConnectionInfo } = await import('./SftpConnectionInfo');
const { queryClient: appQueryClient } = await import('@/lib/queryClient');
const { qk } = await import('@/lib/queryKeys');

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 5000 } },
  });
}

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client, children });
  };
}

const SERVER_ID = 'srv-test-1';

function sftpInfoWithExpiry(expiresAt: number) {
  return {
    enabled: true,
    host: 'sftp.example.com',
    port: 2222,
    username: 'user',
    sftpPassword: 'sftp_token_value',
    expiresAt,
    ttlMs: 300_000,
    ttlOptions: [{ label: '5 minutes', value: 300_000 }],
    permanentTokensEnabled: false,
    permanentToken: null,
  };
}

describe('SftpConnectionInfo — expiry refetch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockGetSftpConnectionInfo.mockReset();
    mockListSftpTokens.mockReset();
    mockListSftpTokens.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('schedules a single refetch of sftpConnectionInfo and sftpTokens shortly after expiresAt', async () => {
    const now = Date.now();
    const expiresAt = now + 30_000; // 30s from now
    mockGetSftpConnectionInfo.mockResolvedValue(sftpInfoWithExpiry(expiresAt));

    const invalidateSpy = vi.spyOn(appQueryClient, 'invalidateQueries');

    const client = makeClient();
    render(
      createElement(
        wrapper(client),
        null,
        createElement(SftpConnectionInfo, { serverId: SERVER_ID, isOwner: true }),
      ),
    );

    // Let the query resolve.
    await vi.advanceTimersByTimeAsync(0);

    // No invalidation before expiry.
    expect(invalidateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: qk.sftpConnectionInfo(SERVER_ID) }),
    );

    // Advance past expiry + 1s grace.
    await vi.advanceTimersByTimeAsync(31_000);

    const calledKeys = invalidateSpy.mock.calls.map((c) => (c[0] as { queryKey?: unknown[] })?.queryKey);
    expect(calledKeys).toContainEqual(qk.sftpConnectionInfo(SERVER_ID));
    expect(calledKeys).toContainEqual(qk.sftpTokens(SERVER_ID));

    // Exactly one refetch per key (no interval polling).
    const sftpInfoCalls = calledKeys.filter(
      (k) => JSON.stringify(k) === JSON.stringify(qk.sftpConnectionInfo(SERVER_ID)),
    );
    const sftpTokensCalls = calledKeys.filter(
      (k) => JSON.stringify(k) === JSON.stringify(qk.sftpTokens(SERVER_ID)),
    );
    expect(sftpInfoCalls).toHaveLength(1);
    expect(sftpTokensCalls).toHaveLength(1);
  });

  it('does not schedule a refetch when the token is already expired', async () => {
    const now = Date.now();
    mockGetSftpConnectionInfo.mockResolvedValue(sftpInfoWithExpiry(now - 5_000));

    const invalidateSpy = vi.spyOn(appQueryClient, 'invalidateQueries');

    const client = makeClient();
    render(
      createElement(
        wrapper(client),
        null,
        createElement(SftpConnectionInfo, { serverId: SERVER_ID, isOwner: true }),
      ),
    );

    await vi.advanceTimersByTimeAsync(60_000);

    const calledKeys = invalidateSpy.mock.calls.map((c) => (c[0] as { queryKey?: unknown[] })?.queryKey);
    expect(calledKeys).not.toContainEqual(qk.sftpConnectionInfo(SERVER_ID));
    expect(calledKeys).not.toContainEqual(qk.sftpTokens(SERVER_ID));
  });

  it('clears the timer on unmount', async () => {
    const now = Date.now();
    const expiresAt = now + 30_000;
    mockGetSftpConnectionInfo.mockResolvedValue(sftpInfoWithExpiry(expiresAt));

    const invalidateSpy = vi.spyOn(appQueryClient, 'invalidateQueries');

    const client = makeClient();
    const { unmount } = render(
      createElement(
        wrapper(client),
        null,
        createElement(SftpConnectionInfo, { serverId: SERVER_ID, isOwner: true }),
      ),
    );

    await vi.advanceTimersByTimeAsync(0);
    unmount();

    await vi.advanceTimersByTimeAsync(60_000);

    const calledKeys = invalidateSpy.mock.calls.map((c) => (c[0] as { queryKey?: unknown[] })?.queryKey);
    expect(calledKeys).not.toContainEqual(qk.sftpConnectionInfo(SERVER_ID));
    expect(calledKeys).not.toContainEqual(qk.sftpTokens(SERVER_ID));
  });
});
