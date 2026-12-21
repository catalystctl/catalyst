import { describe, it, expect, vi, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest, RouteOptions } from 'fastify';
import type { Logger } from 'pino';
import type { EventEmitter } from 'events';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { WebSocketGateway } from '../../websocket/gateway.js';
import { createPluginContext } from '../context.js';
import type { PluginManifest } from '../types.js';
import { PluginRouteTable, registerPluginRouteDispatcher } from '../route-table.js';
import { createEmptyCompiled } from '../../lib/rbac/compile.js';
import type { Compiled, Principal, ServerTarget } from '../../lib/rbac/types.js';

/**
 * Plugin route dispatcher RBAC contract (design §5.7/§13.9, ruling C10):
 * the B3-9 per-caller gate evaluates the request's RBAC principal first —
 * panel tokens via canPanel, server tokens via canServer on the route's
 * :serverId target (one-release target-less compat otherwise), node tokens
 * via canNode on :nodeId — intersecting the API-key ceiling. Requests
 * without an attached principal keep the legacy flat-array semantics for
 * one release. Public routes stay exempt.
 */

function makeLogger(): Logger {
  const logger = {
    child: vi.fn(() => logger),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };
  return logger as unknown as Logger;
}

function makePrisma() {
  return {
    plugin: { findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn() },
    pluginStorage: { findUnique: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn() },
    pluginActionAudit: { create: vi.fn(async () => ({})) },
  } as unknown as PrismaClient;
}

function compiledWith(userId: string, mutate: (compiled: Compiled) => void): Compiled {
  const compiled = createEmptyCompiled(userId);
  mutate(compiled);
  return compiled;
}

let currentPrincipal: Principal | null = null;
let currentPerms: string[] = [];

const authenticate = vi.fn(async (req: FastifyRequest, reply: FastifyReply) => {
  if (!req.headers.authorization) {
    reply.status(401).send({ success: false, error: 'Unauthorized' });
    return;
  }
  req.user = {
    userId: currentPrincipal?.user.userId ?? 'u_caller',
    permissions: currentPerms,
    ...(currentPrincipal ? { rbacPrincipal: currentPrincipal } : {}),
  };
});

afterEach(() => {
  authenticate.mockClear();
  currentPrincipal = null;
  currentPerms = [];
});

async function build(options: {
  grants?: string[];
  manifest?: Partial<PluginManifest>;
  getServerTarget?: (serverId: string) => Promise<ServerTarget | null>;
} = {}) {
  const app = Fastify({ logger: false });
  const table = new PluginRouteTable();
  registerPluginRouteDispatcher(app, table, {
    authenticate,
    permissionsProvider: () => options.grants ?? [],
    ...(options.getServerTarget ? { getServerTarget: options.getServerTarget } : {}),
  });

  const routes: RouteOptions[] = [];
  const ctx = createPluginContext(
    {
      name: 'authz-plugin',
      version: '1.0.0',
      displayName: 'Authz',
      description: '',
      author: '',
      catalystVersion: '>=1.0.0',
      permissions: [],
      ...options.manifest,
    } as PluginManifest,
    undefined,
    makePrisma(),
    makeLogger(),
    {} as WebSocketGateway,
    routes,
    [],
    new Map(),
    new Map(),
    new Map(),
    { emit: vi.fn(), on: vi.fn() } as unknown as EventEmitter,
    undefined,
    undefined,
    () => options.grants ?? [],
    undefined,
  );

  function register(handlerRoutes: RouteOptions[]) {
    for (const r of handlerRoutes) ctx.registerRoute(r);
    for (const r of routes) table.register('authz-plugin', r);
  }

  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, register };
}

const authed = { authorization: 'Bearer x' };

describe('plugin-rbac dispatcher — principal path', () => {
  it('allows a panel token held by the principal, 403s otherwise', async () => {
    const { app, register } = await build();
    register([{
      method: 'GET',
      url: '/settings',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['settings.read'] },
    }]);

    currentPrincipal = { user: compiledWith('u1', (c) => c.panel.add('settings.read')), key: null };
    const allowed = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/settings', headers: authed });
    expect(allowed.statusCode).toBe(200);

    currentPrincipal = { user: compiledWith('u2', () => {}), key: null };
    const denied = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/settings', headers: authed });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({ success: false, code: 'PLUGIN_ROUTE_FORBIDDEN', error: 'Permission denied' });
    await app.close();
  });

  it('keeps any-of semantics across declared tokens', async () => {
    const { app, register } = await build();
    register([{
      method: 'GET',
      url: '/mixed',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['settings.read', 'server.create'] },
    }]);
    currentPrincipal = { user: compiledWith('u1', (c) => c.panel.add('server.create')), key: null };
    const res = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/mixed', headers: authed });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('intersects a scoped API-key ceiling; allPermissions keys inherit the user answer', async () => {
    const { app, register } = await build();
    register([{
      method: 'GET',
      url: '/settings',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['settings.read'] },
    }]);
    const user = compiledWith('u1', (c) => c.panel.add('settings.read'));

    currentPrincipal = {
      user,
      key: { allPermissions: false, compiled: compiledWith('apikey:k1', () => {}) },
    };
    const scoped = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/settings', headers: authed });
    expect(scoped.statusCode).toBe(403);

    currentPrincipal = {
      user,
      key: { allPermissions: true, compiled: compiledWith('apikey:k1', () => {}) },
    };
    const all = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/settings', headers: authed });
    expect(all.statusCode).toBe(200);
    await app.close();
  });

  it('evaluates server tokens with canServer on the :serverId target', async () => {
    const target: ServerTarget = { id: 'srv1', nodeId: 'n1', ownerId: 'owner1' };
    const { app, register } = await build({
      getServerTarget: async (serverId) => (serverId === 'srv1' ? { ...target } : { id: serverId, nodeId: 'n1', ownerId: 'owner1' }),
    });
    register([{
      method: 'GET',
      url: '/servers/:serverId/files',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['file.read'] },
    }]);

    // Per-server grant on srv1 only.
    currentPrincipal = {
      user: compiledWith('u1', (c) => c.server.set('srv1', new Set(['file.read']))),
      key: null,
    };
    const allowed = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/servers/srv1/files', headers: authed });
    expect(allowed.statusCode).toBe(200);
    const denied = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/servers/srv2/files', headers: authed });
    expect(denied.statusCode).toBe(403);

    // Owner implicit set applies on the target.
    currentPrincipal = { user: compiledWith('owner1', (c) => { c.ownerImplicit = true; }), key: null };
    const owner = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/servers/srv1/files', headers: authed });
    expect(owner.statusCode).toBe(200);
    await app.close();
  });

  it('fails closed when the server target cannot be loaded', async () => {
    const { app, register } = await build({ getServerTarget: async () => null });
    register([{
      method: 'GET',
      url: '/servers/:serverId/files',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['file.read'] },
    }]);
    currentPrincipal = { user: compiledWith('u1', (c) => { c.superuser = true; }), key: null };
    const res = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/servers/srv1/files', headers: authed });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('applies the one-release target-less compat check for server tokens without :serverId', async () => {
    const { app, register } = await build();
    register([{
      method: 'GET',
      url: '/files',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['file.read'] },
    }]);

    currentPrincipal = { user: compiledWith('u1', (c) => c.serversAll.add('file.read')), key: null };
    const allServers = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/files', headers: authed });
    expect(allServers.statusCode).toBe(200);

    // A single-server grant must not widen into the target-less answer.
    currentPrincipal = {
      user: compiledWith('u2', (c) => c.server.set('srv1', new Set(['file.read']))),
      key: null,
    };
    const oneServer = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/files', headers: authed });
    expect(oneServer.statusCode).toBe(403);
    await app.close();
  });

  it('evaluates node tokens on the :nodeId target', async () => {
    const { app, register } = await build();
    register([{
      method: 'GET',
      url: '/nodes/:nodeId/status',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['node.read'] },
    }]);
    currentPrincipal = {
      user: compiledWith('u1', (c) => c.node.set('n1', new Set(['node.read']))),
      key: null,
    };
    const allowed = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/nodes/n1/status', headers: authed });
    expect(allowed.statusCode).toBe(200);
    const denied = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/nodes/n2/status', headers: authed });
    expect(denied.statusCode).toBe(403);
    await app.close();
  });

  it('requires an all-node grant for node tokens without a :nodeId target', async () => {
    const { app, register } = await build();
    register([{
      method: 'GET',
      url: '/status',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['node.read'] },
    }]);
    currentPrincipal = {
      user: compiledWith('u1', (c) => c.node.set('n1', new Set(['node.read']))),
      key: null,
    };
    const targeted = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/status', headers: authed });
    expect(targeted.statusCode).toBe(403);

    currentPrincipal = {
      user: compiledWith('u2', (c) => c.nodeAll.add('node.read')),
      key: null,
    };
    const allNodes = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/status', headers: authed });
    expect(allNodes.statusCode).toBe(200);
    await app.close();
  });

  it('defaults unknown plugin tokens to panel scope', async () => {
    const { app, register } = await build();
    register([{
      method: 'GET',
      url: '/view',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['my-plugin.view'] },
    }]);
    currentPrincipal = { user: compiledWith('u1', (c) => c.panel.add('my-plugin.view')), key: null };
    const panelHolder = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/view', headers: authed });
    expect(panelHolder.statusCode).toBe(200);

    currentPrincipal = { user: compiledWith('u2', (c) => c.serversAll.add('my-plugin.view')), key: null };
    const serverHolder = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/view', headers: authed });
    expect(serverHolder.statusCode).toBe(403);
    await app.close();
  });

  it('honours a manifest-declared server scope on the :serverId target', async () => {
    const { app, register } = await build({
      manifest: {
        userPermissions: [{ id: 'my-plugin.view', label: 'View', scope: 'server' }],
      },
      getServerTarget: async (serverId) => ({ id: serverId, nodeId: 'n1', ownerId: 'owner1' }),
    });
    register([{
      method: 'GET',
      url: '/servers/:serverId/view',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['my-plugin.view'] },
    }]);

    currentPrincipal = {
      user: compiledWith('u1', (c) => c.server.set('srv1', new Set(['my-plugin.view']))),
      key: null,
    };
    const allowed = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/servers/srv1/view', headers: authed });
    expect(allowed.statusCode).toBe(200);

    // The same token held as a panel grant must not satisfy a server-scoped check.
    currentPrincipal = { user: compiledWith('u2', (c) => c.panel.add('my-plugin.view')), key: null };
    const panelOnly = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/servers/srv1/view', headers: authed });
    expect(panelOnly.statusCode).toBe(403);
    await app.close();
  });

  it('maps retired admin.write through the expanded-set compat for principals', async () => {
    const { app, register } = await build();
    register([{
      method: 'GET',
      url: '/admin-only',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['admin.write'] },
    }]);
    currentPrincipal = { user: compiledWith('u1', (c) => { c.superuser = true; }), key: null };
    const superuser = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/admin-only', headers: authed });
    expect(superuser.statusCode).toBe(200);

    currentPrincipal = { user: compiledWith('u2', (c) => c.panel.add('settings.read')), key: null };
    const plain = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/admin-only', headers: authed });
    expect(plain.statusCode).toBe(403);
    await app.close();
  });
});

describe('plugin-rbac dispatcher — compat and exemptions', () => {
  it('falls back to flat-array hasGrant semantics when no principal is attached', async () => {
    const { app, register } = await build();
    register([{
      method: 'GET',
      url: '/settings',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['settings.read'] },
    }]);
    currentPrincipal = null;
    currentPerms = ['*'];
    const wildcard = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/settings', headers: authed });
    expect(wildcard.statusCode).toBe(200);

    currentPerms = [];
    const none = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/settings', headers: authed });
    expect(none.statusCode).toBe(403);
    await app.close();
  });

  it('never permission-checks a public route, even with a principal attached', async () => {
    const { app, register } = await build({ grants: ['routes.public'] });
    register([{
      method: 'GET',
      url: '/callback',
      handler: async () => ({ ok: true }),
      config: { auth: 'public', requiredPermissions: ['settings.write'] },
    }]);
    currentPrincipal = { user: compiledWith('u1', () => {}), key: null };
    const res = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/callback', headers: authed });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('401s unauthenticated callers before the permission check', async () => {
    const { app, register } = await build();
    register([{
      method: 'GET',
      url: '/settings',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['settings.read'] },
    }]);
    const res = await app.inject({ method: 'GET', url: '/api/plugins/authz-plugin/settings' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
