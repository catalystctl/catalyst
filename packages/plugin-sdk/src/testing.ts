import type {
  PluginAuthBridge,
  PluginAuthRole,
  PluginAuthSession,
  PluginAuthUser,
  PluginBackendContext,
  PluginManifest,
  PluginCollectionAPI,
  PluginFileTunnel,
  PluginRouteOptions,
  ScopedPluginDB,
  PluginEventHandler,
  LoggerLike,
} from './types.js';

export interface MockContext extends PluginBackendContext {
  db: ScopedPluginDB;
  /** Registered routes (for assertions in plugin tests). */
  routes: PluginRouteOptions[];
  /** Calls queued on the mock file tunnel. */
  fileTunnelCalls: { nodeId: string; operation: string; serverUuid: string; filePath: string; data?: unknown }[];
  /** Await in-flight async event handlers; rethrows the first rejection. */
  flushEvents(): Promise<void>;
}

export interface MockContextOptions {
  /** Stable install id exposed via `ctx.installId`. Default `"inst_test"`. */
  installId?: string;
  fileTunnel?: PluginFileTunnel;
  auth?: PluginAuthBridge;
  /** Seed storage entries before the plugin runs. */
  storage?: Record<string, unknown>;
}

function isUnsafePathSegment(part: string): boolean {
  return !part || part === '__proto__' || part === 'constructor' || part === 'prototype';
}

function splitSafePath(path: string): string[] | null {
  if (!path) return null;
  const parts = path.split('.');
  for (const part of parts) {
    if (isUnsafePathSegment(part)) return null;
  }
  return parts;
}

function getByPath(doc: any, path: string): unknown {
  if (!doc || typeof doc !== 'object') return undefined;
  const parts = splitSafePath(path);
  if (!parts) return undefined;
  let cur: any = doc;
  for (const part of parts) {
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined;
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function setByPath(doc: any, path: string, value: unknown): void {
  if (!doc || typeof doc !== 'object') return;
  const parts = splitSafePath(path);
  if (!parts) return;
  let cur: any = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') return;
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  const last = parts[parts.length - 1];
  if (last === '__proto__' || last === 'constructor' || last === 'prototype') return;
  cur[last] = value;
}

function matchFilter(doc: any, filter: any): boolean {
  if (!filter || typeof filter !== 'object') return true;
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or') {
      if (!Array.isArray(value) || !(value as any[]).some((s) => matchFilter(doc, s))) return false;
      continue;
    }
    if (key === '$and') {
      if (!Array.isArray(value) || !(value as any[]).every((s) => matchFilter(doc, s))) return false;
      continue;
    }
    const docValue = getByPath(doc, key);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const op = value as Record<string, any>;
      const opKeys = Object.keys(op);
      if (opKeys.length > 0 && opKeys.every((k) => k.startsWith('$'))) {
        if (op.$eq !== undefined && docValue !== op.$eq) return false;
        if (op.$ne !== undefined && docValue === op.$ne) return false;
        if (op.$gt !== undefined && !((docValue as any) > op.$gt)) return false;
        if (op.$gte !== undefined && !((docValue as any) >= op.$gte)) return false;
        if (op.$lt !== undefined && !((docValue as any) < op.$lt)) return false;
        if (op.$lte !== undefined && !((docValue as any) <= op.$lte)) return false;
        if (op.$in !== undefined && !(Array.isArray(op.$in) && op.$in.includes(docValue))) return false;
        if (op.$nin !== undefined && Array.isArray(op.$nin) && op.$nin.includes(docValue)) return false;
        if (op.$exists !== undefined) {
          const exists = docValue !== undefined && docValue !== null;
          if (op.$exists !== exists) return false;
        }
        if (op.$regex !== undefined) {
          const regex = typeof op.$regex === 'string' ? new RegExp(op.$regex, op.$flags || '') : op.$regex;
          if (!regex.test(String(docValue ?? ''))) return false;
        }
        continue;
      }
    }
    if (docValue !== value) return false;
  }
  return true;
}

function applyUpdate(target: any, update: any): void {
  if (!update || typeof update !== 'object') return;
  const hasOps = update.$set || update.$unset || update.$inc || update.$push || update.$pull;
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) setByPath(target, k, v);
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      const parts = splitSafePath(k);
      if (!parts) continue;
      if (parts.length === 1) {
        const last = parts[0];
        if (last === '__proto__' || last === 'constructor' || last === 'prototype') continue;
        delete target[last];
        continue;
      }
      let cur = target;
      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        if (part === '__proto__' || part === 'constructor' || part === 'prototype') {
          cur = undefined;
          break;
        }
        cur = cur?.[part];
      }
      const last = parts[parts.length - 1];
      if (cur && typeof cur === 'object' && last !== '__proto__' && last !== 'constructor' && last !== 'prototype') {
        delete cur[last];
      }
    }
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) {
      const cur = getByPath(target, k);
      setByPath(target, k, (typeof cur === 'number' ? cur : 0) + (v as number));
    }
  }
  if (update.$push) {
    for (const [k, v] of Object.entries(update.$push)) {
      const cur = getByPath(target, k);
      const arr = Array.isArray(cur) ? cur : [];
      arr.push(v);
      setByPath(target, k, arr);
    }
  }
  if (update.$pull) {
    for (const [k, v] of Object.entries(update.$pull)) {
      const cur = getByPath(target, k);
      if (!Array.isArray(cur)) continue;
      setByPath(
        target,
        k,
        typeof v === 'object' && v !== null
          ? cur.filter((item: any) => !matchFilter(item, v))
          : cur.filter((item: any) => item !== v),
      );
    }
  }
  if (!hasOps) {
    for (const [k, v] of Object.entries(update)) {
      if (k.startsWith('$')) continue;
      setByPath(target, k, v);
    }
  }
}

function resolveConfigValue(value: unknown): unknown {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as any).type === 'string' &&
    ['string', 'number', 'boolean', 'select', 'text', 'password', 'object', 'array'].includes(
      (value as any).type,
    )
  ) {
    const keys = Object.keys(value as object);
    const meta = new Set(['type', 'default', 'description', 'options', 'required', 'enum', 'min', 'max', 'label']);
    if (keys.length === 1 && keys[0] === 'type') return (value as any).default;
    if (keys.some((k) => k !== 'type' && meta.has(k)) && keys.every((k) => meta.has(k))) {
      return (value as any).default;
    }
  }
  return value;
}

export function createMockLogger(): LoggerLike {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    trace: () => {},
    child: () => createMockLogger(),
  };
}

export function createMockCollection(): PluginCollectionAPI {
  const data: any[] = [];
  return {
    async find(filter?: any, options?: any) {
      let results = filter ? data.filter((d) => matchFilter(d, filter)) : [...data];
      if (options?.sort) {
        for (const [field, dir] of Object.entries(options.sort as Record<string, 1 | -1>)) {
          results.sort((a, b) => {
            const av = getByPath(a, field) as any;
            const bv = getByPath(b, field) as any;
            if (av === bv) return 0;
            return av < bv ? -dir : dir;
          });
        }
      }
      if (options?.skip) results = results.slice(options.skip);
      if (options?.limit) results = results.slice(0, options.limit);
      return results;
    },
    async findOne(filter: any) {
      const results = await this.find(filter, { limit: 1 });
      return results[0] || null;
    },
    async insert(doc: any) {
      const item = {
        ...doc,
        _id: String(Date.now()) + Math.random().toString(36).slice(2, 6),
        _createdAt: new Date().toISOString(),
        _updatedAt: new Date().toISOString(),
      };
      data.push(item);
      return item;
    },
    async update(filter: any, update: any) {
      const items = data.filter((d) => matchFilter(d, filter));
      for (const item of items) {
        applyUpdate(item, update);
        item._updatedAt = new Date().toISOString();
      }
      return items.length;
    },
    async delete(filter: any) {
      let count = 0;
      for (let i = data.length - 1; i >= 0; i--) {
        if (matchFilter(data[i], filter)) {
          data.splice(i, 1);
          count++;
        }
      }
      return count;
    },
    async count(filter?: any) {
      if (!filter) return data.length;
      return data.filter((d) => matchFilter(d, filter)).length;
    },
  };
}

export function createMockContext(
  manifest: PluginManifest,
  config?: Record<string, any>,
  options: MockContextOptions = {},
): MockContext {
  const storage = new Map<string, any>(Object.entries(options.storage ?? {}));
  const routes: PluginRouteOptions[] = [];
  const middlewares: any[] = [];
  const eventHandlers = new Map<string, Set<PluginEventHandler>>();
  const runtimeConfig: Record<string, any> = {};
  const collections = new Map<string, PluginCollectionAPI>();
  const exposedApis = new Map<string, (params: any) => Promise<any>>();
  const eventPromises = new Set<Promise<void>>();
  const fileTunnelCalls: MockContext['fileTunnelCalls'] = [];
  let fileTunnelSeq = 0;

  // Seed runtime config from plain values or schema defaults
  const seed = config || manifest.config || {};
  for (const [k, v] of Object.entries(seed)) {
    runtimeConfig[k] = resolveConfigValue(v);
  }

  const logger = createMockLogger();

  const emit = (event: string, data: any): void => {
    for (const handler of eventHandlers.get(event) || []) {
      const tracked = Promise.resolve()
        .then(() => handler(data))
        .catch((err) => {
          logger.error({ event, err }, 'Mock event handler rejected');
          throw err;
        });
      // The handler error is surfaced by flushEvents(); attach a noop catch so
      // Node does not report it as an unhandled rejection in the meantime.
      tracked.catch(() => {});
      eventPromises.add(tracked as Promise<void>);
    }
  };

  const defaultAuth: PluginAuthBridge = {
    async findUser(): Promise<PluginAuthUser | null> {
      return null;
    },
    async createUser(input): Promise<PluginAuthUser> {
      return {
        id: 'mock-user',
        email: input.email,
        username: input.username,
        name: input.name,
        image: input.image ?? null,
        emailVerified: input.emailVerified ?? false,
        banned: false,
        lockedUntil: null,
      };
    },
    async createSession(): Promise<PluginAuthSession> {
      return { token: 'mock-session', expiresAt: new Date(Date.now() + 86_400_000) };
    },
    async listRoles(): Promise<PluginAuthRole[]> {
      return [];
    },
    async listUserRoles(): Promise<PluginAuthRole[]> {
      return [];
    },
    async assignRoles(): Promise<void> {},
    async removeRoles(): Promise<void> {},
  };

  const defaultFileTunnel: PluginFileTunnel = {
    async queueRequest(nodeId, operation, serverUuid, filePath, data) {
      fileTunnelCalls.push({ nodeId, operation, serverUuid, filePath, data });
      return { requestId: `mock-${++fileTunnelSeq}`, success: true, data: {} };
    },
  };

  const getCollection = (name: string): PluginCollectionAPI => {
    let collection = collections.get(name);
    if (!collection) {
      collection = createMockCollection();
      collections.set(name, collection);
    }
    return collection;
  };

  return {
    manifest,
    originalConfig: manifest.config,
    installId: options.installId ?? 'inst_test',
    db: {
      servers: { findMany: async () => [], findUnique: async () => null, count: async () => 0, update: async () => null },
      users: { findMany: async () => [], findUnique: async () => null, count: async () => 0, update: async () => null },
      pluginStorage: {
        findUnique: async () => null,
        upsert: async () => null,
        deleteMany: async () => null,
        findMany: async () => [],
      },
      plugin: {
        findUnique: async () => null,
        update: async () => null,
      },
      collection: (name) => getCollection(name),
    },
    logger,
    wsGateway: { registerPluginWsHandler: () => {}, unregisterPluginWsHandlers: () => {} },
    registerRoute: (routeOptions) => routes.push(routeOptions),
    registerMiddleware: (handler, middlewareOptions) => {
      if (middlewareOptions?.scope === 'route') {
        throw new Error(
          'Route-scoped middleware is not supported. Use registerRoute() with onRequest/preHandler hooks for route-specific behavior.',
        );
      }
      middlewares.push({ handler, scope: middlewareOptions?.scope ?? 'global' });
    },
    onWebSocketMessage: () => {},
    sendWebSocketMessage: () => {},
    scheduleTask: () => {},
    on: (event, handler) => {
      if (!eventHandlers.has(event)) eventHandlers.set(event, new Set());
      eventHandlers.get(event)!.add(handler);
    },
    emit,
    getConfig: (key) => runtimeConfig[key],
    setConfig: async (key, value) => {
      runtimeConfig[key] = value;
    },
    getStorage: async (key) => storage.get(key) ?? null,
    setStorage: async (key, value) => {
      storage.set(key, value);
    },
    deleteStorage: async (key) => {
      storage.delete(key);
    },
    collection: (name) => getCollection(name),
    getDeclaredEvents: () => manifest.events,
    emitTyped: (event, data) => emit(event, data),
    exposeApi: (name, handler) => {
      exposedApis.set(name, handler);
    },
    callPluginApi: async (pluginName, apiName, params) => {
      if (pluginName !== manifest.name) {
        throw new Error(`MockContext cannot call "${pluginName}.${apiName}": cross-plugin RPC is not simulated`);
      }
      const handler = exposedApis.get(apiName);
      if (!handler) throw new Error(`Plugin "${manifest.name}" does not expose API "${apiName}"`);
      return handler(params);
    },
    getUserId: (request) => request?.user?.userId || request?.user?.id || null,
    hasPermission: (request, ...required) => {
      const perms: string[] = request?.user?.permissions ?? [];
      if (perms.includes('*')) return true;
      return required.some((p) => perms.includes(p));
    },
    requirePermission: (...required) => {
      return async (request: any, reply: any) => {
        const perms: string[] = request?.user?.permissions ?? [];
        if (perms.includes('*') || required.some((p) => perms.includes(p))) return;
        return reply.status(403).send({ success: false, error: 'Permission denied' });
      };
    },
    canServer: async () => false,
    canNode: async () => false,
    fileTunnel: options.fileTunnel ?? defaultFileTunnel,
    auth: options.auth ?? defaultAuth,
    routes,
    fileTunnelCalls,
    async flushEvents() {
      while (eventPromises.size > 0) {
        const batch = [...eventPromises];
        eventPromises.clear();
        const settled = await Promise.allSettled(batch);
        const failed = settled.find((result) => result.status === 'rejected') as PromiseRejectedResult | undefined;
        if (failed) throw failed.reason;
      }
    },
  };
}

export class TestPluginHarness<T extends { onLoad?: any; onEnable?: any; onDisable?: any; onUnload?: any }> {
  private plugin: T;
  private context: MockContext;

  constructor(plugin: T, manifest: PluginManifest, config?: Record<string, any>) {
    this.plugin = plugin;
    this.context = createMockContext(manifest, config);
  }

  async load() {
    if (this.plugin.onLoad) {
      await this.plugin.onLoad(this.context);
    }
    await this.context.flushEvents();
    return this.context;
  }

  async enable() {
    if (this.plugin.onEnable) {
      await this.plugin.onEnable(this.context);
    }
    await this.context.flushEvents();
    return this.context;
  }

  async disable() {
    if (this.plugin.onDisable) {
      await this.plugin.onDisable(this.context);
    }
    await this.context.flushEvents();
    return this.context;
  }

  async unload() {
    if (this.plugin.onUnload) {
      await this.plugin.onUnload(this.context);
    }
    await this.context.flushEvents();
    return this.context;
  }

  getContext() {
    return this.context;
  }
}

export function createTestPlugin<T extends { onLoad?: any; onEnable?: any; onDisable?: any; onUnload?: any }>(
  plugin: T,
  manifest: PluginManifest,
  config?: Record<string, any>,
): TestPluginHarness<T> {
  return new TestPluginHarness(plugin, manifest, config);
}

// ── Licensing stub ──────────────────────────────────────────────────────────

export interface MockLicenseOptions {
  /** Content key the stub returns. Default: 32 zero bytes. */
  dek?: Uint8Array;
  entitlements?: string[];
  expiresAt?: string;
  cached?: boolean;
  /** Resolve `false` to exercise the `failMode: 'open'` degradation path. */
  enabled?: boolean;
  error?: string;
}

/**
 * Stub license activation so plugin tests can exercise bootstrap logic
 * without a running license server.
 *
 * ```ts
 * const license = createMockLicense({ entitlements: ['bzip2'] });
 * // pass `license.activateLicense` wherever your bootstrap expects the real one
 * ```
 */
export function createMockLicense(opts: MockLicenseOptions = {}) {
  const activation = {
    enabled: opts.enabled ?? true,
    dek: opts.enabled === false ? null : (opts.dek ?? new Uint8Array(32)),
    entitlements: opts.entitlements ?? [],
    expiresAt: opts.expiresAt ?? new Date(Date.now() + 86_400_000).toISOString(),
    cached: opts.cached ?? false,
    ...(opts.error ? { error: opts.error } : {}),
  };
  return {
    activation,
    activateLicense: async () => activation,
  };
}
