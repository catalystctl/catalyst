import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createTypedContext, defineTypedContext } from '../context.js';
import { createMockContext } from '../testing.js';
import type { PluginBackendContext, PluginManifest } from '../types.js';

const manifest: PluginManifest = {
  name: 'typed-context-test',
  version: '1.0.0',
  displayName: 'Typed Context Test',
  description: 'fixture',
  author: 'test',
  catalystVersion: '>=1.0.0',
  permissions: [],
  config: { greeting: 'hi', mode: 'safe' },
};

describe('createTypedContext', () => {
  it('validates config reads/writes and event payloads against schemas', async () => {
    const ctx = createMockContext(manifest, { greeting: 'hello', mode: 'safe' });
    const warn = vi.spyOn(ctx.logger, 'warn');
    const error = vi.spyOn(ctx.logger, 'error');
    const emitted: Array<[string, unknown]> = [];
    ctx.emit = (event, data) => emitted.push([event, data]);

    const typed = defineTypedContext(ctx as unknown as PluginBackendContext, {
      config: { greeting: z.string().min(2), mode: z.enum(['safe', 'fast']) },
      events: { changed: z.object({ id: z.string() }) },
    });

    expect(typed.getConfig('greeting')).toBe('hello');
    await typed.setConfig('greeting', 'world');
    await expect(typed.setConfig('greeting', 'x')).rejects.toThrow(/validation failed/i);
    expect(error).toHaveBeenCalled();

    typed.emit('changed', { id: 'abc' });
    expect(emitted).toEqual([['changed', { id: 'abc' }]]);
    expect(() => typed.emit('changed', { id: 42 } as never)).toThrow(/payload validation failed/i);

    typed.on('changed', () => {});
    expect(warn).not.toHaveBeenCalled();
  });

  it('rejects invalid stored config during construction and rejects route-scoped middleware', () => {
    const ctx = createMockContext(manifest, { greeting: 123 });
    expect(() =>
      createTypedContext(ctx as unknown as PluginBackendContext, { greeting: z.string() }),
    ).toThrow(/Config "greeting" validation failed/);

    const okCtx = createMockContext(manifest, { greeting: 'hello' });
    const typed = createTypedContext(okCtx as unknown as PluginBackendContext, { greeting: z.string() });
    expect(() => typed.registerMiddleware(() => {}, { scope: 'route' })).toThrow(/not supported/i);
  });
});

const demoManifest: PluginManifest = {
  name: 'demo-plugin',
  version: '1.0.0',
  displayName: 'Demo',
  description: 'Demo plugin',
  author: 'Tests',
  catalystVersion: '>=1.95.0',
  permissions: [],
  events: { done: { payload: { id: 'string' } } },
};

function rawContext(overrides: Partial<PluginBackendContext> = {}): PluginBackendContext {
  const base = createMockContext(demoManifest, { greeting: 'hola' });
  return { ...base, ...overrides };
}

describe('createTypedContext', () => {
  it('preserves every host capability on the wrapper', () => {
    const raw = rawContext();
    const ctx = createTypedContext(raw);

    expect(ctx.getUserId).toBeTypeOf('function');
    expect(ctx.hasPermission).toBeTypeOf('function');
    expect(ctx.requirePermission).toBeTypeOf('function');
    expect(ctx.canServer).toBeTypeOf('function');
    expect(ctx.canNode).toBeTypeOf('function');
    expect(ctx.getDeclaredEvents).toBeTypeOf('function');
    expect(ctx.emitTyped).toBeTypeOf('function');
    expect(ctx.exposeApi).toBeTypeOf('function');
    expect(ctx.callPluginApi).toBeTypeOf('function');
    expect(ctx.collection).toBeTypeOf('function');
    expect(ctx.originalConfig).toBe(raw.originalConfig);
    expect(ctx.installId).toBe(raw.installId);
    expect(ctx.fileTunnel).toBe(raw.fileTunnel);
    expect(ctx.auth).toBe(raw.auth);

    const request = { user: { userId: 'u1', permissions: ['server.read'] } };
    expect(ctx.getUserId!(request)).toBe('u1');
    expect(ctx.hasPermission!(request, 'server.read')).toBe(true);
    expect(ctx.getDeclaredEvents()).toEqual(demoManifest.events);
  });

  it('applies config schema defaults and coercions to getConfig', () => {
    const raw = rawContext({
      getConfig: () => undefined,
    });
    const schema = {
      greeting: z.string().default('Hello!'),
      workers: z.coerce.number().default(2),
    };
    const ctx = createTypedContext<{ greeting: string; workers: number }, Record<string, unknown>>(raw, schema);
    expect(ctx.getConfig('greeting')).toBe('Hello!');
    expect(ctx.getConfig('workers')).toBe(2);

    const typed = defineTypedContext(raw, { config: schema });
    const greeting: string = typed.getConfig('greeting') as string;
    expect(greeting).toBe('Hello!');
  });

  it('throws on an invalid stored value and validates setConfig', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), child: vi.fn() };
    const raw = rawContext({
      logger: logger as any,
      getConfig: ((key: string) => (key === 'port' ? 'not-a-number' : undefined)) as any,
      setConfig: vi.fn(async () => {}),
    });
    expect(() =>
      createTypedContext<{ port: number }, Record<string, unknown>>(raw, { port: z.number() }),
    ).toThrow(/Config "port" validation failed/);

    const okRaw = rawContext({
      getConfig: ((key: string) => (key === 'port' ? 8080 : undefined)) as any,
      setConfig: vi.fn(async () => {}),
    });
    const ctx = createTypedContext<{ port: number }, Record<string, unknown>>(okRaw, { port: z.number() });
    expect(ctx.getConfig('port')).toBe(8080);
    await expect(ctx.setConfig('port', 9090 as any)).resolves.toBeUndefined();
    expect((okRaw.setConfig as any)).toHaveBeenCalledWith('port', 9090);
    await expect(ctx.setConfig('port', 'bad' as any)).rejects.toThrow(/validation failed/);
  });

  it('delegates config keys outside the schema and storage/events', async () => {
    const raw = rawContext();
    const ctx = createTypedContext<Record<string, unknown>, { ping: { count: number } }>(raw, {}, { ping: z.object({ count: z.number() }) });
    expect(ctx.getConfig('greeting' as never)).toBe('hola');
    await ctx.setStorage('k', { v: 1 });
    expect(await ctx.getStorage('k')).toEqual({ v: 1 });
    ctx.on('ping', (data) => {
      expect(data.count).toBe(3);
    });
    ctx.emit('ping', { count: 3 });
    await (raw as unknown as { flushEvents: () => Promise<void> }).flushEvents();
  });

  it('rejects invalid event payloads before emitting', () => {
    const raw = rawContext();
    const ctx = createTypedContext<Record<string, unknown>, { ping: { count: number } }>(raw, {}, { ping: z.object({ count: z.number() }) });
    expect(() => ctx.emit('ping', { count: 'nope' as any })).toThrow(/payload validation failed/);
  });
});
