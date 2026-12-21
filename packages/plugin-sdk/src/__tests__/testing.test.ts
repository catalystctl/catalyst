import { describe, expect, it, vi } from 'vitest';
import { createMockContext, createTestPlugin } from '../testing.js';
import type { PluginBackendContext, PluginManifest } from '../types.js';

const manifest: PluginManifest = {
  name: 'mock-plugin',
  version: '1.0.0',
  displayName: 'Mock',
  description: 'Mock plugin',
  author: 'Tests',
  catalystVersion: '>=1.95.0',
  permissions: ['server.read'],
  events: { ready: { payload: { id: 'string' } } },
  config: { greeting: { type: 'string', default: 'Hi' } },
};

describe('createMockContext parity', () => {
  it('implements every PluginBackendContext member', async () => {
    const ctx: PluginBackendContext = createMockContext(manifest);
    const required: (keyof PluginBackendContext)[] = [
      'manifest', 'originalConfig', 'db', 'logger', 'wsGateway', 'registerRoute',
      'registerMiddleware', 'onWebSocketMessage', 'sendWebSocketMessage', 'scheduleTask',
      'on', 'emit', 'getConfig', 'setConfig', 'getStorage', 'setStorage', 'deleteStorage',
      'collection', 'getDeclaredEvents', 'emitTyped', 'exposeApi', 'callPluginApi',
      'getUserId', 'hasPermission', 'requirePermission', 'canServer', 'canNode',
      'fileTunnel', 'auth', 'installId',
    ];
    for (const key of required) {
      expect(ctx[key], `missing ${String(key)}`).toBeDefined();
    }
    expect(ctx.installId).toBe('inst_test');
    expect(ctx.originalConfig).toEqual(manifest.config);
    await expect(ctx.canServer!({}, 'server.read', 'missing')).resolves.toBe(false);
    await expect(ctx.canNode!({}, 'node.read', 'missing')).resolves.toBe(false);
  });

  it('keeps one collection store per name', async () => {
    const ctx = createMockContext(manifest);
    await ctx.collection('tickets').insert({ subject: 'a' });
    await ctx.collection('tickets').insert({ subject: 'b' });
    expect(await ctx.collection('tickets').count()).toBe(2);
    expect(await ctx.collection('other').count()).toBe(0);
    // Collection API via db uses the same per-name store.
    expect(await ctx.db.collection('tickets').count()).toBe(2);
  });

  it('routes plugin-to-plugin RPC through exposed APIs', async () => {
    const ctx = createMockContext(manifest);
    ctx.exposeApi('sum', async (params: any) => params.a + params.b);
    expect(await ctx.callPluginApi('mock-plugin', 'sum', { a: 2, b: 3 })).toBe(5);
    await expect(ctx.callPluginApi('other-plugin', 'sum', {})).rejects.toThrow(/cross-plugin RPC/);
    await expect(ctx.callPluginApi('mock-plugin', 'missing', {})).rejects.toThrow(/does not expose/);
  });

  it('records fileTunnel calls and provides an auth bridge stub', async () => {
    const ctx = createMockContext(manifest);
    const result = await ctx.fileTunnel!.queueRequest('node-1', 'list', 'uuid', '/');
    expect(result.success).toBe(true);
    expect((ctx as any).fileTunnelCalls).toEqual([
      { nodeId: 'node-1', operation: 'list', serverUuid: 'uuid', filePath: '/', data: undefined },
    ]);
    expect(await ctx.auth!.findUser({ userId: 'u' })).toBeNull();
    expect((await ctx.auth!.createSession('u')).token).toBe('mock-session');
    expect(await ctx.auth!.listRoles()).toEqual([]);
  });

  it('tracks async event handlers and surfaces rejections from flushEvents', async () => {
    const ctx = createMockContext(manifest);
    const errors: unknown[] = [];
    ctx.logger.error = (...args: unknown[]) => errors.push(args);
    const seen: string[] = [];
    ctx.on('ready', async (data: any) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      seen.push(data.id);
    });
    ctx.emit('ready', { id: 'one' });
    await ctx.flushEvents();
    expect(seen).toEqual(['one']);

    ctx.on('ready', async () => {
      throw new Error('handler blew up');
    });
    ctx.emit('ready', { id: 'two' });
    await expect(ctx.flushEvents()).rejects.toThrow('handler blew up');
    expect(errors.length).toBeGreaterThan(0);
  });

  it('awaits event handlers from the lifecycle harness', async () => {
    const ran: string[] = [];
    const harness = createTestPlugin(
      {
        async onEnable(ctx: any) {
          ctx.on('ready', async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            ran.push('handled');
          });
          ctx.emit('ready', { id: 'x' });
        },
      },
      manifest,
    );
    await harness.enable();
    expect(ran).toEqual(['handled']);
  });

  it('emitTyped forwards to typed event handlers', async () => {
    const ctx = createMockContext(manifest);
    const handler = vi.fn();
    ctx.on('ready', handler);
    ctx.emitTyped('ready', { id: 'abc' });
    await ctx.flushEvents();
    expect(handler).toHaveBeenCalledWith({ id: 'abc' });
  });
});
