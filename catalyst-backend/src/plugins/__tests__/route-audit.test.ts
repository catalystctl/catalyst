import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';
import type { RouteOptions } from 'fastify';
import { createPluginContext } from '../context.js';

function makeLogger(): Logger {
  return {
    child: () => makeLogger(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger;
}

function makeReply() {
  const reply: any = {
    statusCode: 200,
    sent: false,
    body: null,
    status(code: number) {
      reply.statusCode = code;
      return reply;
    },
    send(body: any) {
      reply.body = body;
      reply.sent = true;
      return reply;
    },
  };
  return reply;
}

function registerRoute(handler: RouteOptions['handler'], auditCreate: ReturnType<typeof vi.fn>) {
  const routes: RouteOptions[] = [];
  const prisma = {
    pluginActionAudit: { create: auditCreate },
  } as any;
  const ctx = createPluginContext(
    {
      name: 'audit-plugin',
      version: '1.0.0',
      displayName: 'Audit',
      description: '',
      author: '',
      catalystVersion: '>=1.0.0',
      permissions: [],
    },
    undefined,
    prisma,
    makeLogger(),
    {} as any,
    routes,
    [],
    new Map(),
    new Map(),
    new Map(),
    { emit: vi.fn(), on: vi.fn() } as any,
  );
  ctx.registerRoute({ method: 'POST', url: '/thing', handler });
  return routes[0];
}

async function auditData(auditCreate: ReturnType<typeof vi.fn>) {
  await vi.waitFor(() => expect(auditCreate).toHaveBeenCalledTimes(1));
  return auditCreate.mock.calls[0][0].data;
}

describe('plugin route audit outcome', () => {
  it.each([400, 502])('records a handled HTTP %i response as a failure', async (statusCode) => {
    const auditCreate = vi.fn().mockResolvedValue({});
    const route = registerRoute(
      async (_request, reply) => reply.status(statusCode).send({ success: false }),
      auditCreate,
    );

    await (route.handler as Function)({ user: { userId: 'u1' }, ip: '127.0.0.1' }, makeReply());

    const data = await auditData(auditCreate);
    expect(data.success).toBe(false);
    expect(data.errorMessage).toBe(`HTTP ${statusCode}`);
    expect(data.details).toMatchObject({ statusCode, route: '/api/plugins/audit-plugin/thing' });
  });

  it('records a thrown error as a failed HTTP 500 outcome', async () => {
    const auditCreate = vi.fn().mockResolvedValue({});
    const route = registerRoute(
      async () => {
        throw new Error('boom');
      },
      auditCreate,
    );

    await expect(
      (route.handler as Function)({ user: { userId: 'u1' }, ip: '127.0.0.1' }, makeReply()),
    ).rejects.toThrow('boom');

    const data = await auditData(auditCreate);
    expect(data.success).toBe(false);
    expect(data.errorMessage).toBe('boom');
    expect(data.details).toMatchObject({ statusCode: 500 });
  });

  it('records a successful response as a success', async () => {
    const auditCreate = vi.fn().mockResolvedValue({});
    const route = registerRoute(
      async () => ({ success: true }),
      auditCreate,
    );

    await (route.handler as Function)({ user: { userId: 'u1' }, ip: '127.0.0.1' }, makeReply());

    const data = await auditData(auditCreate);
    expect(data.success).toBe(true);
    expect(data.errorMessage).toBeNull();
    expect(data.details).toMatchObject({ statusCode: 200 });
  });
});