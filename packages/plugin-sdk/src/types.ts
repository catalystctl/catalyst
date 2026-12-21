import type { PluginLicensing } from './licensing.js';

// Re-exported types from catalyst-backend plugin system
export interface PluginManifest {
  name: string;
  version: string;
  displayName: string;
  description: string;
  author: string;
  catalystVersion: string;
  permissions: string[];
  /**
   * Author-provided reviewer copy for declared scopes (esp. custom ones).
   * Keys must be declared permissions; see `definePermissions()`.
   */
  permissionDescriptions?: Record<string, string>;
  /**
   * Permissions this plugin exposes to the panel's role editor — a separate
   * namespace from `permissions`, which an admin grants to the plugin. See
   * `defineUserPermissions()`.
   */
  userPermissions?: {
    id: string;
    label: string;
    description?: string;
    /** Grant family used by the panel role editor. Defaults to `panel`. */
    scope?: 'panel' | 'server';
  }[];
  backend?: { entry: string };
  frontend?: { entry: string; hasTabs?: boolean; hasComponents?: boolean };
  dependencies?: Record<string, string>;
  config?: Record<string, any>;
  events?: Record<string, { payload: Record<string, any>; description?: string }>;
  storageEngine?: 'legacy' | 'dedicated';
  runtime?: 'legacy' | 'isolated';
  /**
   * External sign-in providers implemented by this plugin (OAuth, SSO).
   * Declared providers are listed on the public /api/auth/oauth-providers
   * endpoint (login-page buttons) while the plugin is enabled.
   */
  authProviders?: {
    id: string;
    label: string;
    /** Route path (relative to the plugin namespace) starting the flow. Default "/authorize". */
    authorizePath?: string;
  }[];
  /**
   * Vendor-owned licensing declaration. Presence of this block flags that the
   * plugin contacts an external license server; see `activateLicense()`.
   */
  licensing?: PluginLicensing;
}

export interface PluginLifecycle {
  onLoad?(context: PluginBackendContext): Promise<void> | void;
  onEnable?(context: PluginBackendContext): Promise<void> | void;
  onDisable?(context: PluginBackendContext): Promise<void> | void;
  onUnload?(context: PluginBackendContext): Promise<void> | void;
}

export interface PluginCollectionAPI {
  find(filter?: any, options?: PluginCollectionOptions): Promise<any[]>;
  findOne(filter: any): Promise<any | null>;
  insert(doc: any): Promise<any>;
  update(filter: any, update: any): Promise<number>;
  delete(filter: any): Promise<number>;
  count(filter?: any): Promise<number>;
}

export interface PluginCollectionOptions {
  sort?: Record<string, 1 | -1>;
  limit?: number;
  skip?: number;
  projection?: Record<string, 0 | 1>;
}

/**
 * Structural Fastify request/reply surfaces used by route handlers. Kept
 * standalone (no fastify dependency, not even type-only) so the SDK compiles
 * without the optional peer installed; the index signature keeps real
 * FastifyRequest/FastifyReply assignable.
 */
export interface PluginHttpRequest {
  user?: any;
  params?: any;
  query?: any;
  body?: any;
  headers?: any;
  [key: string]: any;
}

export interface PluginHttpReply {
  status(code: number): PluginHttpReply;
  send(payload?: any): any;
  [key: string]: any;
}

export type PluginRouteHandler = (request: PluginHttpRequest, reply: PluginHttpReply) => Promise<any> | any;
/** Route-scoped hook executed by the host dispatcher after authentication. */
export type PluginRouteHook = (request: PluginHttpRequest, reply: PluginHttpReply) => Promise<any> | any;
export type PluginMiddlewareHandler = (
  request: PluginHttpRequest,
  reply: PluginHttpReply,
  done: (err?: Error) => void,
) => Promise<void> | void;
export type PluginWebSocketHandler = (data: any, clientId?: string) => Promise<void> | void;
export type PluginTaskHandler = () => Promise<void> | void;
export type PluginEventHandler = (data: any) => Promise<void> | void;

/**
 * Awaited file-operation RPC against a node's server directory, backed by the
 * panel's file tunnel (agent long-poll + HTTP staging). Requests are
 * permission-checked, capped per node, and time out after 60s (longer for
 * large uploads).
 *
 * Binary payloads are typed as Node's Buffer. The SDK compiles with
 * "types": [] (environment-neutral), so Buffer is referenced structurally
 * via the Uint8Array base class it extends at runtime — every Buffer is a
 * Uint8Array, and Buffer.isArray/members used by plugins operate on it.
 */
export interface PluginFileTunnel {
  queueRequest(
    nodeId: string,
    operation: 'list' | 'download' | 'upload' | 'write' | 'create' | 'delete' | 'rename' | 'permissions' | 'compress' | 'decompress' | string,
    serverUuid: string,
    filePath: string,
    data?: Record<string, unknown>,
    uploadData?: Uint8Array,
  ): Promise<{ requestId: string; success: boolean; data?: unknown; error?: string; body?: Uint8Array }>;
}

/**
 * Minimal pino-compatible logger surface used by the typed context wrapper.
 * Structural subset of `pino.Logger` so the SDK does not hard-depend on pino.
 */
export interface LoggerLike {
  info(obj: unknown, msg: string): void;
  info(msg: string): void;
  warn(obj: unknown, msg: string): void;
  warn(msg: string): void;
  error(obj: unknown, msg: string): void;
  error(msg: string): void;
  debug(obj: unknown, msg: string): void;
  debug(msg: string): void;
  trace(obj: unknown, msg: string): void;
  trace(msg: string): void;
  child(bindings: Record<string, unknown>): LoggerLike;
}

/**
 * Scoped database interface describing what plugins actually receive.
 * Mirrors `catalyst-backend`'s `ScopedPluginDB` (standalone copy).
 */
export interface ScopedPluginDB {
  servers: {
    findMany(args?: any): Promise<any>;
    findUnique(args: any): Promise<any>;
    count(args?: any): Promise<number>;
    update(id: string, data: Record<string, any>): Promise<any>;
  };
  users: {
    findMany(args?: any): Promise<any>;
    findUnique(args: any): Promise<any>;
    count(args?: any): Promise<number>;
    update(id: string, data: Record<string, any>): Promise<any>;
  };
  pluginStorage: {
    findUnique(args: any): Promise<any>;
    upsert(args: any): Promise<any>;
    deleteMany(args: any): Promise<any>;
    findMany(args?: any): Promise<any>;
  };
  plugin: {
    findUnique(args: any): Promise<any>;
    update(args: any): Promise<any>;
  };
  collection(name: string): PluginCollectionAPI;
}

/**
 * Route registration options. Standalone copy of the Fastify `RouteOptions`
 * subset the plugin host accepts (kept `any`-ish to avoid a hard fastify dep).
 *
 * `config.auth` controls host authentication for the route:
 *   - 'required' (default) — host auth middleware rejects unauthenticated calls
 *   - 'optional' — a valid session populates request.user; anonymous callers pass
 *   - 'public'   — never authenticated (OAuth redirects/callbacks)
 * Non-required modes require the live `routes.public` permission grant.
 *
 * `config.requiredPermissions` (B3-9): when set to a non-empty array and the
 * route is not `public`, the host dispatcher 403s any authenticated caller
 * whose panel permissions do not satisfy at least one entry (hasGrant
 * semantics: `*` / `admin.write` satisfy any concrete permission, and
 * `admin.read` satisfies read-class permissions). Tokens are normalized
 * (trimmed, shape-validated, deduped) and capped at 16. A route declaring
 * nothing keeps the legacy behaviour of admitting any authenticated caller.
 */
export interface PluginRouteOptions {
  method: string | string[];
  url: string;
  handler: PluginRouteHandler;
  /**
   * Route-scoped hooks. Use these instead of `registerMiddleware(..., {
   * scope: 'route' })`, which the host rejects. Hooks run after host auth
   * and before the route handler; a hook may be a single function or array.
   */
  onRequest?: PluginRouteHook | PluginRouteHook[];
  preHandler?: PluginRouteHook | PluginRouteHook[];
  schema?: any;
  config?: {
    auth?: 'required' | 'optional' | 'public';
    /** Optional per-caller authorization gates enforced by the host dispatcher. */
    requiredPermissions?: string[];
    [key: string]: any;
  };
  [key: string]: any;
}

/**
 * Plugin backend context provided to plugins by the Catalyst host.
 * Mirrors `catalyst-backend`'s `PluginBackendContext` (standalone copy).
 */
export interface PluginBackendContext {
  manifest: PluginManifest;
  originalConfig?: Record<string, any>;
  db: ScopedPluginDB;
  logger: LoggerLike;
  wsGateway: any;
  registerRoute(options: PluginRouteOptions): void;
  /**
   * Register middleware for every route owned by this plugin.
   * `scope: 'route'` is unsupported and throws at registration; use
   * `registerRoute({ onRequest/preHandler })` for route-specific hooks.
   */
  registerMiddleware(handler: any, options?: { scope?: 'global' | 'route' }): void;
  onWebSocketMessage(type: string, handler: PluginWebSocketHandler): void;
  sendWebSocketMessage(target: string, message: any): void;
  scheduleTask(cron: string, handler: PluginTaskHandler): void;
  on(event: string, handler: PluginEventHandler): void;
  emit(event: string, data: any): void;
  getConfig<T = any>(key: string): T | undefined;
  setConfig<T = any>(key: string, value: T): Promise<void>;
  getStorage<T = any>(key: string): Promise<T | null>;
  setStorage<T = any>(key: string, value: T): Promise<void>;
  deleteStorage(key: string): Promise<void>;
  collection(name: string): PluginCollectionAPI;
  getDeclaredEvents(): Record<string, { payload: Record<string, any>; description?: string }> | undefined;
  emitTyped(event: string, data: any): void;
  exposeApi(name: string, handler: (params: any) => Promise<any>): void;
  callPluginApi(pluginName: string, apiName: string, params?: any): Promise<any>;

  /** Host auth sets request.user.userId (not .id). */
  getUserId?(request: any): string | null;
  hasPermission?(request: any, ...required: string[]): boolean;
  requirePermission?(...required: string[]): (request: any, reply: any) => Promise<any> | any;
  /** Target-aware server authorization, including owner grants and API-key ceilings. */
  canServer?(request: PluginHttpRequest, permission: string, serverId: string): Promise<boolean>;
  /** Target-aware node authorization, including API-key ceilings. */
  canNode?(request: PluginHttpRequest, permission: string, nodeId: string): Promise<boolean>;
  /** Awaited file operations against node server directories (file tunnel). Present when the host provides it. */
  fileTunnel?: PluginFileTunnel;
  /**
   * Auth bridge for external sign-in plugins (OAuth/SSO). Every method is
   * live-gated on manifest permissions the admin can revoke:
   * `auth.sessions` → createSession, `auth.users` → findUser/createUser,
   * `roles.assign` → role operations. Present when the host provides it.
   */
  auth?: PluginAuthBridge;
  /**
   * Stable, opaque identity for this panel install. Handed to vendor license
   * servers for seat binding. Identifier, not a secret.
   */
  installId: string;
}

/** User record returned by the plugin auth bridge. */
export interface PluginAuthUser {
  id: string;
  email: string;
  username: string;
  name: string;
  image: string | null;
  emailVerified: boolean;
  banned: boolean;
  lockedUntil: string | null;
}

/** Panel role descriptor used by the plugin auth bridge. */
export interface PluginAuthRole {
  id: string;
  name: string;
  description: string | null;
}

/** Session created by the plugin auth bridge (real better-auth session). */
export interface PluginAuthSession {
  token: string;
  expiresAt: Date;
}

/** Host-provided auth operations for external sign-in flows. */
export interface PluginAuthBridge {
  findUser(by: { userId?: string; email?: string; username?: string }): Promise<PluginAuthUser | null>;
  createUser(input: {
    email: string;
    username: string;
    name: string;
    emailVerified?: boolean;
    image?: string | null;
  }): Promise<PluginAuthUser>;
  createSession(
    userId: string,
    opts?: { rememberMe?: boolean; ipAddress?: string; userAgent?: string; reply?: any },
  ): Promise<PluginAuthSession>;
  listRoles(): Promise<PluginAuthRole[]>;
  listUserRoles(userId: string): Promise<PluginAuthRole[]>;
  assignRoles(userId: string, roleIds: string[], opts?: { reason?: string }): Promise<void>;
  removeRoles(userId: string, roleIds: string[], opts?: { reason?: string }): Promise<void>;
}

/**
 * Typed wrapper around `PluginBackendContext` with strongly-typed config and
 * events generics, as produced by `createTypedContext`. Every host capability
 * is preserved: only config/event accessors are narrowed.
 */
export type TypedPluginContext<
  Config extends Record<string, unknown> = Record<string, unknown>,
  Events extends Record<string, unknown> = Record<string, unknown>,
> = Omit<PluginBackendContext, 'getConfig' | 'setConfig' | 'on' | 'emit'> & {
  getConfig<K extends keyof Config>(key: K): Config[K] | undefined;
  setConfig<K extends keyof Config>(key: K, value: Config[K]): Promise<void>;
  on<E extends keyof Events>(
    event: E extends string ? E : never,
    handler: (data: Events[E]) => void | Promise<void>,
  ): void;
  emit<E extends keyof Events>(event: E extends string ? E : never, data: Events[E]): void;
};
