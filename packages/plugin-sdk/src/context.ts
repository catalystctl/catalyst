/**
 * Typed plugin context wrapper.
 *
 * Wraps the raw `PluginBackendContext` from the Catalyst host and provides
 * strongly-typed config, event, storage, and collection APIs while preserving
 * every host capability (auth helpers, file tunnel, auth bridge, plugin RPC).
 */

import { z } from 'zod';
import type { ZodType } from 'zod';
import type {
  PluginBackendContext,
  PluginMiddlewareHandler,
  PluginRouteOptions,
  PluginWebSocketHandler,
  PluginTaskHandler,
  TypedPluginContext,
  LoggerLike,
} from './types.js';

/** Parse every schema-backed config key once, applying defaults/coercions. */
function parseConfigValues(
  raw: PluginBackendContext,
  configSchema: Record<string, ZodType> | undefined,
): Record<string, unknown> {
  const parsed: Record<string, unknown> = {};
  if (!configSchema) return parsed;
  for (const [key, schema] of Object.entries(configSchema)) {
    const rawValue = raw.getConfig(key);
    const result = schema.safeParse(rawValue);
    if (result.success) {
      parsed[key] = result.data;
      continue;
    }
    if (rawValue === undefined) {
      // Missing optional value: leave it unset (getConfig returns undefined)
      // instead of failing the whole plugin load.
      raw.logger.warn(
        { key, errors: result.error.issues },
        `Plugin config value for "${key}" is missing and has no default`,
      );
      continue;
    }
    const msg = `Config "${key}" validation failed: ${result.error.message}`;
    raw.logger.error({ key, value: rawValue, errors: result.error.issues }, msg);
    throw new Error(msg);
  }
  return parsed;
}

/**
 * Wraps a raw PluginBackendContext with typed Config and Events generics.
 *
 * @example
 * const MyConfig = { greeting: z.string().default('Hello!') };
 * const MyEvents = { 'task-done': z.object({ id: z.string() }) };
 *
 * const ctx = createTypedContext(rawCtx, MyConfig, MyEvents);
 * const greeting = ctx.getConfig('greeting'); // string (default applied)
 * ctx.emit('task-done', { id: 'abc' }); // typed
 */
export function createTypedContext<
  Config extends Record<string, unknown>,
  Events extends Record<string, unknown>,
>(
  raw: PluginBackendContext,
  configSchema?: Record<string, ZodType>,
  eventSchemas?: Record<string, ZodType>,
): TypedPluginContext<Config, Events> {
  const parsedConfig = parseConfigValues(raw, configSchema);

  const typed: TypedPluginContext<Config, Events> = {
    ...raw,

    // ── Metadata ────────────────────────────────────────────────────
    get manifest() {
      return raw.manifest;
    },
    get originalConfig() {
      return raw.originalConfig;
    },
    get installId() {
      return raw.installId;
    },

    // ── Config (parsed once, defaults applied) ──────────────────────
    getConfig<K extends keyof Config>(key: K): Config[K] | undefined {
      const name = key as string;
      if (configSchema && Object.prototype.hasOwnProperty.call(configSchema, name)) {
        return parsedConfig[name] as Config[K] | undefined;
      }
      return raw.getConfig(name) as Config[K] | undefined;
    },

    async setConfig<K extends keyof Config>(key: K, value: Config[K]): Promise<void> {
      const name = key as string;
      let next: unknown = value;
      if (configSchema && configSchema[name]) {
        const result = configSchema[name].safeParse(value);
        if (!result.success) {
          const msg = `Config "${name}" validation failed: ${result.error.message}`;
          raw.logger.error({ key, value, errors: result.error.issues }, msg);
          throw new Error(msg);
        }
        next = result.data;
      }
      parsedConfig[name] = next;
      return raw.setConfig(name, next);
    },

    // ── Typed Events ────────────────────────────────────────────────
    on<E extends keyof Events>(
      event: E extends string ? E : never,
      handler: (data: Events[E]) => void | Promise<void>,
    ): void {
      raw.on(event as string, async (data: unknown) => {
        if (eventSchemas && eventSchemas[event as string]) {
          const schema = eventSchemas[event as string];
          const result = schema.safeParse(data);
          if (!result.success) {
            raw.logger.warn(
              { event, data, errors: result.error.issues },
              `Event payload for "${event as string}" does not match schema`,
            );
          }
        }
        await handler(data as Events[E]);
      });
    },

    emit<E extends keyof Events>(event: E extends string ? E : never, data: Events[E]): void {
      if (eventSchemas && eventSchemas[event as string]) {
        const schema = eventSchemas[event as string];
        const result = schema.safeParse(data);
        if (!result.success) {
          const msg = `Cannot emit event "${event as string}" — payload validation failed: ${result.error.message}`;
          raw.logger.error({ event, data, errors: result.error.issues }, msg);
          throw new Error(msg);
        }
      }
      raw.emit(event as string, data);
    },

    // ── Storage ─────────────────────────────────────────────────────
    getStorage<T = unknown>(key: string): Promise<T | null> {
      return raw.getStorage(key);
    },
    setStorage<T = unknown>(key: string, value: T): Promise<void> {
      return raw.setStorage(key, value);
    },
    deleteStorage(key: string): Promise<void> {
      return raw.deleteStorage(key);
    },

    // ── Database / collections ──────────────────────────────────────
    get db() {
      return raw.db;
    },
    collection(name: string) {
      return raw.collection(name);
    },

    // ── Routes ──────────────────────────────────────────────────────
    registerRoute(options: PluginRouteOptions): void {
      raw.registerRoute(options);
    },
    registerMiddleware(handler: any, options?: { scope?: 'global' | 'route' }): void {
      if (options?.scope === 'route') {
        throw new Error(
          'Route-scoped middleware is not supported. Use registerRoute() with onRequest/preHandler hooks for route-specific behavior.',
        );
      }
      raw.registerMiddleware(handler, options);
    },

    // ── WebSocket ───────────────────────────────────────────────────
    onWebSocketMessage(type: string, handler: PluginWebSocketHandler): void {
      raw.onWebSocketMessage(type, handler);
    },
    sendWebSocketMessage(target: string, message: any): void {
      raw.sendWebSocketMessage(target, message);
    },
    get wsGateway() {
      return raw.wsGateway;
    },

    // ── Tasks ───────────────────────────────────────────────────────
    scheduleTask(cron: string, handler: PluginTaskHandler): void {
      raw.scheduleTask(cron, handler);
    },

    // ── Logging ─────────────────────────────────────────────────────
    get logger(): LoggerLike {
      return raw.logger as LoggerLike;
    },

    // ── Typed events / RPC ──────────────────────────────────────────
    getDeclaredEvents() {
      return raw.getDeclaredEvents();
    },
    emitTyped(event: string, data: any): void {
      raw.emitTyped(event, data);
    },
    exposeApi(name: string, handler: (params: any) => Promise<any>): void {
      raw.exposeApi(name, handler);
    },
    callPluginApi(pluginName: string, apiName: string, params?: any): Promise<any> {
      return raw.callPluginApi(pluginName, apiName, params);
    },

    // ── Host auth / tunnel / auth bridge ────────────────────────────
    getUserId(request: any): string | null {
      return raw.getUserId ? raw.getUserId(request) : null;
    },
    hasPermission(request: any, ...required: string[]): boolean {
      return raw.hasPermission ? raw.hasPermission(request, ...required) : false;
    },
    requirePermission(...required: string[]): (request: any, reply: any) => Promise<any> | any {
      if (raw.requirePermission) return raw.requirePermission(...required);
      return async (_request: any, reply: any) => {
        reply.status?.(503)?.send?.({ success: false, error: 'Permission checks unavailable' });
      };
    },
    get fileTunnel() {
      return raw.fileTunnel;
    },
    get auth() {
      return raw.auth;
    },
  };

  return typed;
}

export type { PluginMiddlewareHandler };

/**
 * Convenience helper that creates a typed context with full type inference.
 *
 * @example
 * const config = { greeting: z.string().default('Hello!') };
 * const events = { 'ping': z.object({ count: z.number() }) };
 *
 * defineTypedContext(raw, { config, events });
 * // Infers: TypedPluginContext<{ greeting: string }, { ping: { count: number } }>
 */
export function defineTypedContext<
  ConfigSchema extends Record<string, ZodType>,
  EventSchema extends Record<string, ZodType>,
>(
  raw: PluginBackendContext,
  options: {
    config?: ConfigSchema;
    events?: EventSchema;
  },
): TypedPluginContext<
  { [K in keyof ConfigSchema]: z.output<ConfigSchema[K]> },
  { [K in keyof EventSchema]: z.output<EventSchema[K]> }
> {
  return createTypedContext(raw, options.config, options.events) as any;
}
