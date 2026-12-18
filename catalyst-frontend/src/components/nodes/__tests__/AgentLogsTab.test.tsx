/**
 * AgentLogsTab live behavior.
 *
 * The Logs tab keeps its history in the TanStack query cache and opens the
 * per-node agent log stream automatically on mount (no refresh button, no
 * manual "Live" click). These tests drive a fake EventSource through the real
 * shared SSE hub and pin: auto-open, batch merge, Clear not resurrecting old
 * lines, and stream teardown on unmount.
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLogEntry } from '../../../types/agent';

const h = vi.hoisted(() => ({ getLogs: vi.fn() }));

vi.mock('../../../services/api/agent', () => ({
  agentApi: { getLogs: h.getLogs },
}));

import { AgentLogsTab } from '../AgentControlPanel';
import { __resetSharedEventSources, __sharedEventSourceStats } from '../../../services/api/sse-hub';

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  readyState = FakeEventSource.CONNECTING;
  url: string;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  listeners = new Map<string, Set<(e: MessageEvent) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
    fakeSources.push(this);
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = FakeEventSource.OPEN;
      this.onopen?.(new Event('open'));
    });
  }

  addEventListener(type: string, handler: EventListenerOrEventListenerObject) {
    const fn = handler as (e: MessageEvent) => void;
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, handler: EventListenerOrEventListenerObject) {
    this.listeners.get(type)?.delete(handler as (e: MessageEvent) => void);
  }

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  emit(type: string, data: unknown) {
    const ev = { data: JSON.stringify(data) } as MessageEvent;
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

const fakeSources: FakeEventSource[] = [];

function logEntry(timestampMs: number, message: string): AgentLogEntry {
  return {
    timestamp: new Date(timestampMs).toISOString(),
    level: 'info',
    target: 'catalyst_agent::test',
    message,
  };
}

function renderTab(nodeId = 'node-1') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <AgentLogsTab nodeId={nodeId} />
    </QueryClientProvider>,
  );
}

describe('AgentLogsTab', () => {
  beforeEach(() => {
    fakeSources.length = 0;
    __resetSharedEventSources();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('BroadcastChannel', undefined);
    h.getLogs.mockReset();
    h.getLogs.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    __resetSharedEventSources();
    vi.unstubAllGlobals();
  });

  it('opens the per-node log stream on mount without user action', async () => {
    renderTab();
    await waitFor(() => expect(fakeSources).toHaveLength(1));
    expect(fakeSources[0].url).toBe('/api/nodes/node-1/agent/logs/stream');
    // Live defaults to on: the control offers Pause, not a manual Live start.
    expect(screen.getByRole('button', { name: /pause/i })).toBeInTheDocument();
  });

  it('renders incoming stream batches', async () => {
    renderTab();
    await waitFor(() => expect(fakeSources).toHaveLength(1));
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      fakeSources[0].emit('agent_logs', {
        nodeId: 'node-1',
        logs: [logEntry(Date.now(), 'hello from the agent')],
      });
    });

    expect(await screen.findByText('hello from the agent')).toBeInTheDocument();
  });

  it('drops cleared lines when a later batch contains them again', async () => {
    const oldLine = logEntry(Date.now() - 60_000, 'old cleared line');
    h.getLogs.mockResolvedValue([oldLine]);

    renderTab();
    expect(await screen.findByText('old cleared line')).toBeInTheDocument();
    await waitFor(() => expect(fakeSources).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: /clear/i }));
    await waitFor(() =>
      expect(screen.queryByText('old cleared line')).not.toBeInTheDocument(),
    );

    const freshLine = logEntry(Date.now() + 60_000, 'brand new line');
    act(() => {
      fakeSources[0].emit('agent_logs', {
        nodeId: 'node-1',
        logs: [oldLine, freshLine],
      });
    });

    expect(await screen.findByText('brand new line')).toBeInTheDocument();
    expect(screen.queryByText('old cleared line')).not.toBeInTheDocument();
  });

  it('closes the stream on unmount', async () => {
    const { unmount } = renderTab();
    await waitFor(() => expect(fakeSources).toHaveLength(1));
    expect(fakeSources[0].closed).toBe(false);

    unmount();

    expect(fakeSources[0].closed).toBe(true);
    expect(__sharedEventSourceStats()).toHaveLength(0);
  });
});
