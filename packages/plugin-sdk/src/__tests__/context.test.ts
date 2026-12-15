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

  it('warns on invalid config during construction and rejects route-scoped middleware', () => {
    const ctx = createMockContext(manifest, { greeting: 123 });
    const warn = vi.spyOn(ctx.logger, 'warn');
    const typed = createTypedContext(ctx as unknown as PluginBackendContext, { greeting: z.string() });
    expect(warn).toHaveBeenCalled();

    expect(() => typed.registerMiddleware(() => {}, { scope: 'route' })).toThrow(/not supported/i);
  });
});
