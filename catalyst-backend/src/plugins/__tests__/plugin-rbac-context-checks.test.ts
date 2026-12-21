import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';
import type { FastifyReply, FastifyRequest, RouteOptions } from 'fastify';
import type { EventEmitter } from 'events';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { WebSocketGateway } from '../../websocket/gateway.js';
import { createPluginContext } from '../context.js';
import type { PluginManifest } from '../types.js';
import { createEmptyCompiled } from '../../lib/rbac/compile.js';
import type { Compiled, Principal } from '../../lib/rbac/types.js';

/**
 * Plugin RBAC cutover contract (design §5.7, §8.7; rulings C3/C10):
 * context.hasPermission / requirePermission evaluate the request's RBAC
 * principal first — panel tokens via canPanel, node/server-family strings
 * through the one-release target-less compat check — and every answer
 * intersects the API-key ceiling. Requests without an attached principal
 * keep the legacy flat-array hasGrant semantics for one release.
 * context.canServer / canNode are the new target-aware checks.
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

function compiledWith(userId: string, mutate: (compiled: Compiled) => void): Compiled {
  const compiled = createEmptyCompiled(userId);
  mutate(compiled);
  return compiled;
}

function principalWith(user: Compiled, key: Principal['key'] = null): Principal {
  return { user, key };
}

function reqWith(principal: Principal | null, permissions: string[] = []): FastifyRequest {
  return {
    user: {
      userId: principal?.user.userId ?? 'u_caller',
      permissions,
      ...(principal ? { rbacPrincipal: principal } : {}),
    },
  } as FastifyRequest;
}

function createCtx(options: {
  grants?: string[];
  manifest?: Partial<PluginManifest>;
  prisma?: PrismaClient | { server: { findUnique: ReturnType<typeof vi.fn> } };
} = {}) {
  const prisma = (options.prisma ?? {
    server: { findUnique: vi.fn(async () => null) },
  }) as PrismaClient;
  const routes: RouteOptions[] = [];
  const logger = makeLogger();
  const manifest = {
    name: 'rbac-plugin',
    version: '1.0.0',
    displayName: 'RBAC',
    description: '',
    author: '',
    catalystVersion: '>=1.0.0',
    permissions: [],
    ...options.manifest,
  };
  const ctx = createPluginContext(
    manifest as PluginManifest,
    undefined,
    prisma,
    logger,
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
  );
  return { ctx, prisma, routes, logger };
}

describe('plugin-rbac context.hasPermission — principal path', () => {
  it('allows a panel token held in the compiled panel set, denies when absent', () => {
    const { ctx } = createCtx();
    const held = principalWith(compiledWith('u1', (c) => c.panel.add('settings.read')));
    const missing = principalWith(compiledWith('u2', () => {}));
    expect(ctx.hasPermission(reqWith(held), 'settings.read')).toBe(true);
    expect(ctx.hasPermission(reqWith(missing), 'settings.read')).toBe(false);
  });

  it('keeps any-of semantics across several required tokens', () => {
    const { ctx } = createCtx();
    const principal = principalWith(compiledWith('u1', (c) => c.panel.add('server.create')));
    expect(ctx.hasPermission(reqWith(principal), 'settings.read', 'server.create')).toBe(true);
    expect(ctx.hasPermission(reqWith(principal), 'settings.read', 'settings.write')).toBe(false);
  });

  it('treats a superuser principal as holding every panel token', () => {
    const { ctx } = createCtx();
    const superuser = principalWith(compiledWith('u1', (c) => { c.superuser = true; }));
    expect(ctx.hasPermission(reqWith(superuser), 'settings.write')).toBe(true);
    expect(ctx.hasPermission(reqWith(superuser), 'my-plugin.anything')).toBe(true);
  });

  it('intersects a scoped API-key ceiling on the same target (ruling C10)', () => {
    const { ctx } = createCtx();
    const user = compiledWith('u1', (c) => c.panel.add('settings.read'));
    const keyWithout = { allPermissions: false, compiled: compiledWith('apikey:k1', () => {}) };
    const keyWith = {
      allPermissions: false,
      compiled: compiledWith('apikey:k1', (c) => c.panel.add('settings.read')),
    };
    expect(ctx.hasPermission(reqWith(principalWith(user, keyWithout)), 'settings.read')).toBe(false);
    expect(ctx.hasPermission(reqWith(principalWith(user, keyWith)), 'settings.read')).toBe(true);
  });

  it('lets an allPermissions key inherit the live user answer', () => {
    const { ctx } = createCtx();
    const user = compiledWith('u1', (c) => c.panel.add('settings.read'));
    const key = { allPermissions: true, compiled: compiledWith('apikey:k1', () => {}) };
    expect(ctx.hasPermission(reqWith(principalWith(user, key)), 'settings.read')).toBe(true);
    expect(ctx.hasPermission(reqWith(principalWith(user, key)), 'settings.write')).toBe(false);
  });

  it('answers node-family strings target-less through the compat check (any node grant)', () => {
    const { ctx } = createCtx();
    const onOneNode = principalWith(compiledWith('u1', (c) => {
      c.node.set('n1', new Set(['node.read']));
    }));
    const noNodes = principalWith(compiledWith('u2', () => {}));
    expect(ctx.hasPermission(reqWith(onOneNode), 'node.read')).toBe(true);
    expect(ctx.hasPermission(reqWith(noNodes), 'node.read')).toBe(false);
  });

  it('answers server-family strings target-less as an all-server check', () => {
    const { ctx } = createCtx();
    const allServers = principalWith(compiledWith('u1', (c) => c.serversAll.add('file.read')));
    const oneServerOnly = principalWith(compiledWith('u2', (c) => {
      c.server.set('srv1', new Set(['file.read']));
    }));
    expect(ctx.hasPermission(reqWith(allServers), 'file.read')).toBe(true);
    // A single-server grant must not widen into a target-less allow.
    expect(ctx.hasPermission(reqWith(oneServerOnly), 'file.read')).toBe(false);
  });

  it('defaults unknown plugin tokens to panel scope', () => {
    const { ctx } = createCtx();
    const panelHolder = principalWith(compiledWith('u1', (c) => c.panel.add('my-plugin.view')));
    const serverHolder = principalWith(compiledWith('u2', (c) => c.serversAll.add('my-plugin.view')));
    expect(ctx.hasPermission(reqWith(panelHolder), 'my-plugin.view')).toBe(true);
    expect(ctx.hasPermission(reqWith(serverHolder), 'my-plugin.view')).toBe(false);
  });

  it('honours a manifest-declared server scope for an unknown token', () => {
    const { ctx } = createCtx({
      manifest: {
        userPermissions: [{ id: 'my-plugin.view', label: 'View', scope: 'server' }],
      },
    });
    const serverHolder = principalWith(compiledWith('u1', (c) => c.serversAll.add('my-plugin.view')));
    const panelHolder = principalWith(compiledWith('u2', (c) => c.panel.add('my-plugin.view')));
    expect(ctx.hasPermission(reqWith(serverHolder), 'my-plugin.view')).toBe(true);
    expect(ctx.hasPermission(reqWith(panelHolder), 'my-plugin.view')).toBe(false);
  });

  it('maps retired admin.write/admin.read strings through the expanded-set compat', () => {
    const { ctx } = createCtx();
    const superuser = principalWith(compiledWith('u1', (c) => { c.superuser = true; }));
    const plain = principalWith(compiledWith('u2', (c) => c.panel.add('settings.read')));
    expect(ctx.hasPermission(reqWith(superuser), 'admin.write')).toBe(true);
    expect(ctx.hasPermission(reqWith(superuser), 'admin.read')).toBe(true);
    expect(ctx.hasPermission(reqWith(plain), 'admin.write')).toBe(false);
    expect(ctx.hasPermission(reqWith(plain), 'admin.read')).toBe(false);
  });
});

describe('plugin-rbac context.hasPermission — one-release legacy fallback', () => {
  it('uses flat-array hasGrant semantics when no principal is attached', () => {
    const { ctx } = createCtx();
    expect(ctx.hasPermission(reqWith(null, ['*']), 'anything.at.all')).toBe(true);
    expect(ctx.hasPermission(reqWith(null, ['settings.read']), 'settings.read')).toBe(true);
    expect(ctx.hasPermission(reqWith(null, ['admin.write']), 'settings.write')).toBe(true);
    expect(ctx.hasPermission(reqWith(null, ['settings.read']), 'settings.write')).toBe(false);
    expect(ctx.hasPermission(reqWith(null, []), 'settings.read')).toBe(false);
  });
});

describe('plugin-rbac context.requirePermission', () => {
  it('passes when the principal holds one of the tokens', async () => {
    const { ctx } = createCtx();
    const principal = principalWith(compiledWith('u1', (c) => c.panel.add('settings.read')));
    const reply = { status: vi.fn(() => reply), send: vi.fn() } as unknown as FastifyReply;
    await ctx.requirePermission('settings.read')(reqWith(principal), reply);
    expect(reply.status).not.toHaveBeenCalled();
  });

  it('403s with the legacy shape when the principal lacks every token', async () => {
    const { ctx } = createCtx();
    const principal = principalWith(compiledWith('u1', () => {}));
    const reply = { status: vi.fn(() => reply), send: vi.fn() } as unknown as FastifyReply;
    await ctx.requirePermission('settings.read', 'settings.write')(reqWith(principal), reply);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith({
      success: false,
      error: 'Permission denied: requires one of [settings.read, settings.write]',
    });
  });

  it('enforces the key ceiling in the preHandler path', async () => {
    const { ctx } = createCtx();
    const user = compiledWith('u1', (c) => c.panel.add('settings.read'));
    const key = { allPermissions: false, compiled: compiledWith('apikey:k1', () => {}) };
    const reply = { status: vi.fn(() => reply), send: vi.fn() } as unknown as FastifyReply;
    await ctx.requirePermission('settings.read')(reqWith(principalWith(user, key)), reply);
    expect(reply.status).toHaveBeenCalledWith(403);
  });
});

describe('plugin-rbac context.canServer / canNode — target-aware checks', () => {
  const target = { id: 'srv1', nodeId: 'n1', ownerId: 'owner1' };

  function ctxWithServer(found: boolean) {
    return createCtx({
      prisma: {
        server: {
          findUnique: vi.fn(async () => (found ? { ...target } : null)),
        },
      },
    });
  }

  it('allows a per-server grant on the target server', async () => {
    const { ctx } = ctxWithServer(true);
    const principal = principalWith(compiledWith('u1', (c) => {
      c.server.set('srv1', new Set(['file.read']));
    }));
    await expect(ctx.canServer(reqWith(principal), 'file.read', 'srv1')).resolves.toBe(true);
  });

  it('denies a per-server grant held on a different server', async () => {
    const { ctx } = ctxWithServer(true);
    const principal = principalWith(compiledWith('u1', (c) => {
      c.server.set('srv2', new Set(['file.read']));
    }));
    await expect(ctx.canServer(reqWith(principal), 'file.read', 'srv1')).resolves.toBe(false);
  });

  it('preserves owner implicit permissions (and their exclusions)', async () => {
    const { ctx } = ctxWithServer(true);
    const owner = principalWith(compiledWith('owner1', (c) => { c.ownerImplicit = true; }));
    const stranger = principalWith(compiledWith('u2', () => {}));
    // file.read is in the owner implicit set.
    await expect(ctx.canServer(reqWith(owner), 'file.read', 'srv1')).resolves.toBe(true);
    await expect(ctx.canServer(reqWith(stranger), 'file.read', 'srv1')).resolves.toBe(false);
    // server.suspend is excluded from the owner implicit set.
    await expect(ctx.canServer(reqWith(owner), 'server.suspend', 'srv1')).resolves.toBe(false);
  });

  it('intersects the API-key ceiling on the server target', async () => {
    const { ctx } = ctxWithServer(true);
    const user = compiledWith('u1', (c) => c.server.set('srv1', new Set(['file.read'])));
    const key = {
      allPermissions: false,
      compiled: compiledWith('apikey:k1', (c) => c.server.set('srv1', new Set(['file.write']))),
    };
    await expect(ctx.canServer(reqWith(principalWith(user, key)), 'file.read', 'srv1')).resolves.toBe(false);
  });

  it('fails closed for an unknown server id', async () => {
    const { ctx } = ctxWithServer(false);
    const superuser = principalWith(compiledWith('u1', (c) => { c.superuser = true; }));
    await expect(ctx.canServer(reqWith(superuser), 'file.read', 'missing')).resolves.toBe(false);
  });

  it('fails closed when the target lookup throws', async () => {
    const { ctx } = createCtx({
      prisma: { server: { findUnique: vi.fn(async () => { throw new Error('db down'); }) } },
    });
    const superuser = principalWith(compiledWith('u1', (c) => { c.superuser = true; }));
    await expect(ctx.canServer(reqWith(superuser), 'file.read', 'srv1')).resolves.toBe(false);
  });

  it('evaluates canNode on the exact node target', async () => {
    const { ctx } = createCtx();
    const principal = principalWith(compiledWith('u1', (c) => {
      c.node.set('n1', new Set(['node.read']));
    }));
    const allNodes = principalWith(compiledWith('u2', (c) => c.nodeAll.add('node.read')));
    await expect(ctx.canNode(reqWith(principal), 'node.read', 'n1')).resolves.toBe(true);
    await expect(ctx.canNode(reqWith(principal), 'node.read', 'n2')).resolves.toBe(false);
    await expect(ctx.canNode(reqWith(allNodes), 'node.read', 'n2')).resolves.toBe(true);
  });
});

describe('plugin-rbac registerRoute family stamping (design §5.7/§13.9)', () => {
  it('stamps canonical, manifest-scoped and default-panel families into route config', () => {
    const { ctx, routes } = createCtx({
      manifest: {
        userPermissions: [{ id: 'my-plugin.view', label: 'View', scope: 'server' }],
      },
    });
    ctx.registerRoute({
      method: 'GET',
      url: '/servers/:serverId/view',
      handler: async () => ({ ok: true }),
      config: {
        requiredPermissions: ['file.read', 'node.read', 'settings.read', 'my-plugin.view', 'my-plugin.unknown'],
      },
    } as RouteOptions);
    expect(routes).toHaveLength(1);
    expect(routes[0]!.config?.requiredPermissionFamilies).toEqual({
      'file.read': 'server',
      'node.read': 'node',
      'settings.read': 'panel',
      'my-plugin.view': 'server',
      'my-plugin.unknown': 'panel',
    });
  });

  it('warns for a server-family token on a route without :serverId (one release)', () => {
    const { ctx, logger } = createCtx();
    ctx.registerRoute({
      method: 'GET',
      url: '/files',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['file.read'] },
    } as RouteOptions);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ permission: 'file.read' }),
      expect.stringContaining('without a :serverId'),
    );
  });

  it('does not warn when the route carries a :serverId segment', () => {
    const { ctx, logger } = createCtx();
    ctx.registerRoute({
      method: 'GET',
      url: '/servers/:serverId/files',
      handler: async () => ({ ok: true }),
      config: { requiredPermissions: ['file.read'] },
    } as RouteOptions);
    const deprecationWarnings = vi.mocked(logger.warn).mock.calls.filter(
      ([, message]) => String(message).includes('without a :serverId'),
    );
    expect(deprecationWarnings).toHaveLength(0);
  });
});
