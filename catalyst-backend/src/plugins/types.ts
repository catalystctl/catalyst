import type { FastifyRequest, FastifyReply, RouteOptions } from 'fastify';
import type { Logger } from 'pino';

/**
 * Scoped database interface describing what plugins actually receive.
 * Replaces the raw PrismaClient typing that was incorrect.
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
 * Structured collection API for plugin storage.
 * Each collection is backed by a single PluginStorage key storing a JSON array.
 */
export interface PluginCollectionAPI {
  find(filter?: any, options?: PluginCollectionOptions): Promise<any[]>;
  findOne(filter: any): Promise<any | null>;
  insert(doc: any): Promise<any>;
  update(filter: any, update: any): Promise<number>;
  delete(filter: any): Promise<number>;
  count(filter?: any): Promise<number>;
}

/**
 * Options for collection queries.
 */
export interface PluginCollectionOptions {
  sort?: Record<string, 1 | -1>;
  limit?: number;
  skip?: number;
  projection?: Record<string, 0 | 1>;
}

/**
 * Plugin component slot configuration for UI integration.
 */
export interface PluginComponentSlotConfig {
  slot: string;
  component: string;
  props?: Record<string, any>;
  order?: number;
  requiredPermissions?: string[];
}

/**
 * Typed plugin config schema definition.
 */
export interface PluginConfigSchema {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  default?: any;
  description?: string;
  required?: boolean;
  enum?: any[];
  min?: number;
  max?: number;
}

/**
 * Schema for a declared plugin event.
 */
export interface PluginEventSchema {
  payload: Record<string, any>;
  description?: string;
}

/** A permission a plugin exposes for panel roles. */
export interface PluginUserPermission {
  id: string;
  label: string;
  description?: string;
  /**
   * Grant family for this token (design §5.7). `panel` tokens are panel
   * grants; `server` tokens are server-family grants evaluated with
   * canServer against a target server. Defaults to `panel`.
   */
  scope?: 'panel' | 'server';
}

/**
 * Plugin manifest structure from plugin.json
 */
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
   * Keys validated against `permissions` at discovery; rendered verbatim in
   * the safety-consent dialog and permission reviewers.
   */
  permissionDescriptions?: Record<string, string>;
  /**
   * Role-facing permissions this plugin exposes to the panel's role editor —
   * a separate namespace from `permissions`, which is the plugin's own API
   * capability list. The plugin's frontend gates its tabs, pages and slot
   * components on the same ids via `requiredPermissions`.
   */
  userPermissions?: PluginUserPermission[];
  runtime?: 'legacy' | 'isolated';
  storageEngine?: 'legacy' | 'dedicated';
  backend?: {
    entry: string;
  };
  frontend?: {
    entry: string;
    hasTabs?: boolean;
    hasComponents?: boolean;
  };
  dependencies?: Record<string, string>;
  config?: Record<string, any>;
  events?: Record<string, PluginEventSchema>;
  /**
   * External sign-in providers implemented by this plugin (OAuth redirects,
   * SSO bridges). Declared providers power the login-page buttons via the
   * public /api/auth/oauth-providers endpoint.
   */
  authProviders?: PluginAuthProviderDecl[];
  /**
   * Vendor-owned licensing declaration. Catalyst never issues or validates
   * keys: the plugin's own bootstrap talks to `licenseServer`. The block
   * exists so the phone-home is disclosed to admins before enablement and so
   * encrypted payloads are enforced at install time.
   */
  licensing?: PluginLicensing;
}

/**
 * Declared licensing behaviour. See `PluginLicensingSchema` in validator.ts
 * for the validation rules this mirrors.
 */
export interface PluginLicensing {
  /** Vendor activation endpoint the plugin's bootstrap calls to validate a key. */
  licenseServer: string;
  /** Store / purchase page surfaced to admins when activation fails. */
  buyUrl?: string;
  /** Hostnames contacted for licensing. Defaults to the `licenseServer` hostname. */
  contact?: string[];
  /** True when the plugin ships an encrypted backend payload (`backend/*.enc`). */
  encrypted?: boolean;
  /** What a non-encrypted plugin does when it cannot activate. Ignored when `encrypted`. */
  failMode?: 'closed' | 'open';
  /** Activation cache lifetime in hours. Default 168 (7 days). */
  cacheTtlHours?: number;
}

/** A sign-in provider declared in a plugin manifest. */
export interface PluginAuthProviderDecl {
  id: string;
  label: string;
  /** Route path (relative to the plugin's route namespace) that starts the flow. Defaults to "/authorize". */
  authorizePath?: string;
}

/**
 * Plugin state in database
 */
export interface PluginState {
  name: string;
  enabled: boolean;
  version: string;
  installedAt: Date;
  enabledAt?: Date;
  config?: Record<string, any>;
}

/**
 * Plugin lifecycle status
 */
export enum PluginStatus {
  UNLOADED = 'unloaded',
  LOADING = 'loading',
  LOADED = 'loaded',
  ENABLED = 'enabled',
  DISABLED = 'disabled',
  ERROR = 'error',
}

/**
 * Route handler type
 */
export type PluginRouteHandler = (
  request: FastifyRequest,
  reply: FastifyReply
) => Promise<any> | any;

/**
 * Middleware handler type - Fastify hook style with error-first done callback.
 * Supports both new Fastify-style (req, reply, done) and legacy Express-style (req, reply, next)
 * at runtime via parameter count detection.
 */
export type PluginMiddlewareHandler = (
  request: FastifyRequest,
  reply: FastifyReply,
  done: (err?: Error) => void
) => Promise<void> | void;

/**
 * Internal middleware entry storing handler and scope.
 * Only `global` is supported; the union is retained so old plugin payloads
 * still type-check and receive an explicit runtime error.
 */
export interface PluginMiddlewareEntry {
  handler: (...args: any[]) => any;
  scope: 'global' | 'route';
}

/**
 * WebSocket message handler
 */
export type PluginWebSocketHandler = (data: any, clientId?: string) => Promise<void> | void;

/**
 * Task handler for scheduled tasks
 */
export type PluginTaskHandler = () => Promise<void> | void;

/**
 * Scoped WebSocket host surface exposed to plugins (B3-2). Replaces the raw
 * `WebSocketGateway` so a plugin cannot reach host internals such as the
 * `clients`/`agents` connection maps. Only the methods plugins legitimately
 * need are exposed; `sendToAgent` is gated on the plugin's live effective
 * grants (console.write / server.write) by the facade built in
 * `capabilities.ts`.
 */
export interface PluginWebSocketHost {
  /** Send a frame to a node agent. Gated on console.write / server.write. */
  sendToAgent(nodeId: string, message: unknown): Promise<boolean>;
  /** Broadcast a message to every authenticated browser client. */
  broadcastToAuthenticated(message: unknown): void;
  /** Send to one authenticated browser client; returns whether it was sent. */
  sendToClient(clientId: string, message: unknown): boolean;
  /** Register a prefixed plugin WS message handler for dispatch. */
  registerPluginWsHandler(
    type: string,
    handler: (data: any, clientId?: string, userId?: string) => Promise<void> | void,
    pluginName: string,
  ): void;
  /** Unregister every WS handler owned by a plugin (called on disable/unload). */
  unregisterPluginWsHandlers(pluginName: string): void;
}

/**
 * Awaited file-operation RPC against a node's server directory, backed by the
 * panel's file tunnel (agent long-poll + HTTP staging). Requests are
 * permission-checked, capped per node, and time out after 60s (longer for
 * large uploads).
 */
export interface PluginFileTunnel {
  queueRequest(
    nodeId: string,
    operation: string,
    serverUuid: string,
    filePath: string,
    data?: Record<string, unknown>,
    uploadData?: Buffer,
  ): Promise<{ requestId: string; success: boolean; data?: unknown; error?: string; body?: Buffer }>;
}

/**
 * Event handler
 */
export type PluginEventHandler = (data: any) => Promise<void> | void;

/**
 * Plugin backend context provided to plugins
 */
export interface PluginBackendContext {
  // Plugin metadata
  manifest: PluginManifest;
  /** Original config schema from plugin.json (never mutated by setConfig) */
  originalConfig?: Record<string, any>;

  // Core services
  db: ScopedPluginDB;
  logger: Logger;
  wsGateway: PluginWebSocketHost;

  // Route registration
  registerRoute(options: RouteOptions): void;

  // Register middleware for every plugin route. `scope: 'route'` is rejected;
  // use registerRoute({ onRequest/preHandler }) for route-specific hooks.
  registerMiddleware(handler: any, options?: { scope?: 'global' | 'route' }): void;

  // WebSocket hooks
  onWebSocketMessage(type: string, handler: PluginWebSocketHandler): void;
  sendWebSocketMessage(target: string, message: any): void;

  // Task scheduling
  scheduleTask(cron: string, handler: PluginTaskHandler): void;

  // Events
  on(event: string, handler: PluginEventHandler): void;
  emit(event: string, data: any): void;

  // Configuration
  getConfig<T = any>(key: string): T | undefined;
  setConfig<T = any>(key: string, value: T): Promise<void>;

  // Storage (plugin-scoped key-value store)
  getStorage<T = any>(key: string): Promise<T | null>;
  setStorage<T = any>(key: string, value: T): Promise<void>;
  deleteStorage(key: string): Promise<void>;

  // Structured storage - collection API
  collection(name: string): PluginCollectionAPI;

  // Event type safety
  getDeclaredEvents(): Record<string, PluginEventSchema> | undefined;
  emitTyped(event: string, data: any): void;

  // Plugin-to-plugin RPC
  exposeApi(name: string, handler: (params: any) => Promise<any>): void;
  callPluginApi(pluginName: string, apiName: string, params?: any): Promise<any>;

  /**
   * Resolve the authenticated user id from a Fastify request.
   * Host auth sets `request.user.userId` (not `.id`).
   */
  getUserId(request: any): string | null;

  /**
   * Soft permission check for the request caller. Evaluates the request's
   * RBAC principal when host auth attached one (panel tokens via canPanel;
   * node/server-family strings through the one-release target-less compat
   * check, intersecting any API-key ceiling). Requests without an attached
   * principal keep the legacy flat request.user.permissions semantics for
   * one release.
   */
  hasPermission(request: any, ...required: string[]): boolean;

  /**
   * preHandler factory that 403s unless the user holds one of the given permissions.
   * Host auth still runs first; this layers capability checks on top.
   * Same principal-first evaluation as hasPermission.
   */
  requirePermission(...required: string[]): (request: any, reply: any) => Promise<any> | any;

  /**
   * Target-aware server check (design §5.7): resolves the request principal
   * and evaluates canServer against the loaded server target. Fail-closed:
   * an unknown server id or unresolvable principal answers false. Owner
   * implicit permissions and API-key ceilings apply exactly as on panel
   * routes. Suspension (423) stays a route concern, not this check.
   */
  canServer(request: FastifyRequest, permission: string, serverId: string): Promise<boolean>;

  /**
   * Target-aware node check (design §5.7): resolves the request principal
   * and evaluates canNode on the given node. Fail-closed when the principal
   * cannot be resolved.
   */
  canNode(request: FastifyRequest, permission: string, nodeId: string): Promise<boolean>;

  /**
   * Awaited file operations against node server directories via the panel's
   * file tunnel. Present when the host provides it (standard deployment).
   */
  fileTunnel?: PluginFileTunnel;

  /**
   * Stable, opaque identity for this panel install. Handed to vendor license
   * servers for seat binding. Identifier, not a secret.
   */
  installId: string;

  /**
   * Auth bridge for external sign-in plugins (OAuth,
   * SSO). Every method is live-gated on manifest permissions the admin can
   * revoke at any time:
   *   - `auth.sessions`  → createSession
   *   - `auth.users`     → findUser / createUser
   *   - `roles.assign`   → listRoles / listUserRoles / assignRoles / removeRoles
   * Present when the host provides it (standard deployment).
   */
  auth?: PluginAuthBridge;
}

/** User record shape returned by the plugin auth bridge. */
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

/** Session created by the plugin auth bridge. */
export interface PluginAuthSession {
  token: string;
  expiresAt: Date;
}

/**
 * Host-provided auth operations for external sign-in flows. Sessions are
 * real better-auth sessions (same cookie as password login); role changes
 * are audited like admin-driven ones.
 */
export interface PluginAuthBridge {
  /** Look up a panel user by id, email or username. */
  findUser(by: { userId?: string; email?: string; username?: string }): Promise<PluginAuthUser | null>;
  /**
   * Create a panel user (no credential account — such users sign in through
   * the plugin). Throws on duplicate email/username.
   */
  createUser(input: {
    email: string;
    username: string;
    name: string;
    emailVerified?: boolean;
    image?: string | null;
  }): Promise<PluginAuthUser>;
  /**
   * Create a better-auth session and set the session cookie on `reply`
   * when given. Returns the session token/expiry.
   */
  createSession(
    userId: string,
    opts?: {
      rememberMe?: boolean;
      ipAddress?: string;
      userAgent?: string;
      reply?: any;
    },
  ): Promise<PluginAuthSession>;
  /** List panel roles (id/name/description). */
  listRoles(): Promise<PluginAuthRole[]>;
  /** Roles currently assigned to a user. */
  listUserRoles(userId: string): Promise<PluginAuthRole[]>;
  /** Assign roles to a user (additive; audited). */
  assignRoles(userId: string, roleIds: string[], opts?: { reason?: string }): Promise<void>;
  /** Remove roles from a user (audited). */
  removeRoles(userId: string, roleIds: string[], opts?: { reason?: string }): Promise<void>;
}

/**
 * Plugin backend entry point
 */
export interface PluginBackend {
  onLoad?(context: PluginBackendContext): Promise<void> | void;
  onEnable?(context: PluginBackendContext): Promise<void> | void;
  onDisable?(context: PluginBackendContext): Promise<void> | void;
  onUnload?(context: PluginBackendContext): Promise<void> | void;
}

/**
 * Loaded plugin instance
 */
export interface LoadedPlugin {
  manifest: PluginManifest;
  status: PluginStatus;
  context: PluginBackendContext;
  backend?: PluginBackend;
  routes: RouteOptions[];
  middlewares: PluginMiddlewareEntry[];
  wsHandlers: Map<string, PluginWebSocketHandler>;
  tasks: Map<string, { cron: string; handler: PluginTaskHandler; job?: any }>;
  eventHandlers: Map<string, Set<PluginEventHandler>>;
  error?: Error;
  loadedAt?: Date;
  enabledAt?: Date;
  /** Original route handlers stored for disable/enable lifecycle */
  originalHandlers?: Map<string, RouteOptions['handler']>;
  /** Runtime ref toggled on enable/disable to gate route handlers */
  enabledRef?: { value: boolean };
  /** Worker thread host for isolated runtime */
  workerHost?: any;
  /** Resolved on-disk path; lets enablePlugin activate a plugin that loaded inert. */
  resolvedPath?: string;
}

/**
 * Plugin frontend tab configuration
 */
export interface PluginTabConfig {
  id: string;
  label: string;
  icon?: string;
  component: string;
  location: 'admin' | 'server';
  order?: number;
  requiredPermissions?: string[];
}

/**
 * Plugin frontend route configuration
 */
export interface PluginRouteConfig {
  path: string;
  component: string;
  requiredPermissions?: string[];
}

/**
 * Plugin frontend manifest
 */
export interface PluginFrontendManifest {
  routes?: PluginRouteConfig[];
  tabs?: PluginTabConfig[];
  components?: Record<string, string>;
}
