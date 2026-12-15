/**
 * Regression (audit 01-backend-security #5): WebSocket cookie/token auth and
 * the SSE routes must use the shared session resolver and reject banned or
 * locked accounts (previously they only checked auth.api.getSession).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { resolutionMock } = vi.hoisted(() => ({ resolutionMock: vi.fn() }));
vi.mock('../lib/session-user', () => ({
  resolveSessionUserFromHeaders: (...args: any[]) => resolutionMock(...args),
  resolveSessionUser: async () => null,
}));

import { WebSocketGateway } from '../websocket/gateway.js';
import { adminEventsRoutes } from '../routes/admin-events.js';
import { sseEventsRoutes } from '../routes/sse-events.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const loggerStub: any = {
  child: () => loggerStub,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function makePrisma() {
  return {
    systemSetting: { findUnique: async () => null },
    server: { findUnique: async () => null },
    serverAccess: { findMany: async () => [] },
    user: { findUnique: async () => null },
  } as any;
}

function makeSocket() {
  const state: { sent: any[]; closed: boolean } = { sent: [], closed: false };
  return {
    state,
    readyState: 1,
    on: () => {},
    once: () => {},
    off: () => {},
    send: (d: any) => state.sent.push(d),
    close: () => {
      state.closed = true;
    },
    terminate: () => {},
    ping: () => {},
  };
}

beforeEach(() => {
  resolutionMock.mockReset();
});

describe('WebSocket auth account policy', () => {
  it('rejects a locked account on cookie auth', async () => {
    resolutionMock.mockResolvedValue({ ok: false, reason: 'ACCOUNT_LOCKED' });
    const gw = new WebSocketGateway(makePrisma(), loggerStub);
    const socket = makeSocket();
    await (gw as any).handleClientConnection(socket, {
      headers: { cookie: 'better-auth.session_token=abc' },
    } as any);
    const messages = socket.state.sent.map((d) => JSON.parse(d));
    expect(messages.some((m) => m.code === 'ACCOUNT_LOCKED')).toBe(true);
    expect(socket.state.closed).toBe(true);
    gw.destroy();
  });

  it('rejects a banned account on the client_handshake token path', async () => {
    resolutionMock.mockResolvedValue({ ok: false, reason: 'ACCOUNT_BANNED' });
    const gw = new WebSocketGateway(makePrisma(), loggerStub);
    const socket = makeSocket();
    (gw as any).clients.set('c1', {
      userId: '',
      socket,
      authenticated: false,
      subscriptions: new Set<string>(),
      consoleSubscriptions: new Set<string>(),
    });
    await (gw as any).handleClientMessage(
      'c1',
      JSON.stringify({ type: 'client_handshake', token: 'session-token' }),
    );
    const messages = socket.state.sent.map((d) => JSON.parse(d));
    expect(messages.some((m) => m.code === 'ACCOUNT_BANNED')).toBe(true);
    expect(socket.state.closed).toBe(true);
    expect((gw as any).clients.has('c1')).toBe(false);
    gw.destroy();
  });
});

describe('SSE auth account policy', () => {
  it('rejects a locked account on the server event stream', async () => {
    resolutionMock.mockResolvedValue({ ok: false, reason: 'ACCOUNT_LOCKED' });
    const app = Fastify({ logger: false });
    const gw = {
      getSseEventSubscriberCount: () => 0,
      getGlobalSseSubscriberCount: () => 0,
    } as any;
    app.register((sub: any) => sseEventsRoutes(sub, gw));
    const res = await app.inject({ method: 'GET', url: '/s1/events' });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('ACCOUNT_LOCKED');
    await app.close();
  });

  it('rejects a banned account on the admin event stream', async () => {
    resolutionMock.mockResolvedValue({ ok: false, reason: 'ACCOUNT_BANNED' });
    const app = Fastify({ logger: false });
    const gw = { getAdminSseSubscriberCount: () => 0 } as any;
    app.register((sub: any) => adminEventsRoutes(sub, gw));
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('ACCOUNT_BANNED');
    await app.close();
  });

  it('does not call auth.api.getSession directly in gateway or SSE routes', () => {
    for (const rel of [
      '../websocket/gateway-connection.ts',
      '../websocket/gateway-client.ts',
      '../routes/sse-events.ts',
      '../routes/admin-events.ts',
    ]) {
      const src = readFileSync(path.join(HERE, rel), 'utf8');
      expect(src).toContain('resolveSessionUserFromHeaders');
      expect(src).not.toContain('auth.api.getSession');
    }
  });
});
