import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import type { Logger } from 'pino';
import type { RouteOptions } from 'fastify';
import { createPluginContext } from '../context.js';
import { PluginRouteTable, registerPluginRouteDispatcher } from '../route-table.js';

function makeLogger(): Logger {
  return {
    child: () => makeLogger(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger;
}

function makeHarness() {
  const routes: RouteOptions[] = [];
  const middlewares: Array<{ handler: (...args: any[]) => any; scope: 'global' | 'route' }> = [];
  const prisma = {
    pluginActionAudit: { create: vi.fn().mockResolvedValue({}) },
  } as any;
  const ctx = createPluginContext(
    {
      name: 'middleware-plugin',
      version: '1.0.0',
      displayName: 'Middleware',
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
    middlewares,
    new Map(),
    new Map(),
    new Map(),
    { emit: vi.fn(), on: vi.fn() } as any,
  );
  return { ctx, routes, middlewares };
}

describe('plugin middleware registration', () => {
  it('accepts plugin-wide middleware', () => {
    const { ctx, middlewares } = makeHarness();
    const handler = vi.fn();

    ctx.registerMiddleware(handler);
    ctx.registerMiddleware(handler, { scope: 'global' });

    expect(middlewares).toEqual([
      { handler, scope: 'global' },
      { handler, scope: 'global' },
    ]);
  });

  it('rejects route-scoped middleware instead of silently never running it', () => {
    const { ctx, middlewares } = makeHarness();

    expect(() => ctx.registerMiddleware(vi.fn(), { scope: 'route' })).toThrow(
      /Route-scoped middleware is not supported.*registerRoute\(\).*onRequest\/preHandler/i,
    );
    expect(middlewares).toEqual([]);
  });
});

describe('supported route-hook API', () => {
  it('runs onRequest and preHandler hooks attached to registerRoute', async () => {
    const { ctx, routes } = makeHarness();
    const app = Fastify({ logger: false });
    const table = new PluginRouteTable();
    registerPluginRouteDispatcher(app, table);
    const calls: string[] = [];

    ctx.registerRoute({
      method: 'GET',
      url: '/hooked',
      onRequest: async () => {
        calls.push('onRequest');
      },
      preHandler: [
        async () => {
          calls.push('preHandler');
        },
      ],
      handler: async () => {
        calls.push('handler');
        return { success: true };
      },
    });
    table.register('middleware-plugin', routes[0]);

    const res = await app.inject({ method: 'GET', url: '/api/plugins/middleware-plugin/hooked' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(calls).toEqual(['onRequest', 'preHandler', 'handler']);
    await app.close();
  });
});