import fs from 'fs/promises';
import { existsSync } from 'node:fs';
import { describeError } from '../utils/describe-error.js';
import path from 'path';
import { pathToFileURL } from 'url';
import { watch } from 'chokidar';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { Logger } from 'pino';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { WebSocketGateway } from '../websocket/gateway.js';
import type { PluginManifest, LoadedPlugin, PluginStatus } from './types.js';
import { validateManifest, isVersionCompatible, validateDependencies, isValidPluginName } from './validator.js';
import { getInstallId } from '../lib/install-id.js';
import { createPluginContext, runMiddleware } from './context.js';
import { captureSystemError } from '../services/error-logger.js';
import { PluginRegistry } from './registry.js';
import { createGatedHandler, DEFAULT_GATE_CONFIG, setPluginGateEnabled } from './runtime/request-gate.js';
import { PluginWorkerHost } from './runtime/plugin-worker-host.js';
import { createIsolatedDispatcher } from './runtime/isolated-context.js';
import { fileURLToPath } from 'url';
import { PluginRouteTable, registerPluginRouteDispatcher } from './route-table.js';
import { normalizePermissionList, consentStateFor, PluginConsentRequiredError } from './safety.js';
import EventEmitter from 'events';
import { buildRuntimeConfig, isStoredSchemaPollution, getDeclaredFieldType } from './config-utils.js';
import {
  decryptPluginConfigSecrets,
  encryptPluginConfigSecrets,
  pluginConfigHasPlaintextSecret,
} from '../lib/secrets-at-rest.js';
import { getCurrentVersion } from '../lib/panel-version.js';

// Real panel version (package.json) — hardcoded values rejected every plugin
// whose manifest declared a realistic minimum catalystVersion.
const CATALYST_VERSION = getCurrentVersion();

/** Safety columns needed to compute consent in the loader (no grants — consent only). */
const CONSENT_SELECT = {
  safetyAcceptedAt: true,
  safetyDisclaimerVersion: true,
  safetyAcceptedPluginVersion: true,
  safetyAcceptedPermissions: true,
} as const;

export class PluginLoader {
  private pluginsDir: string;
  private prisma: PrismaClient;
  private logger: Logger;
  private wsGateway: WebSocketGateway;
  private fastify: FastifyInstance;
  private registry: PluginRegistry;
  private eventEmitter: EventEmitter;
  private watcher?: ReturnType<typeof watch>;
  private hotReloadEnabled: boolean;
  private hotReloadDebounceTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private readonly HOT_RELOAD_DEBOUNCE_MS = 500;
  /** Live effective permission grants per plugin name (admin-controlled). */
  private effectiveGrants = new Map<string, string[]>();
  /** Plugin HTTP handlers served by the catch-all dispatcher (post-listen safe). */
  private readonly routeTable = new PluginRouteTable();
  private dispatcherRegistered = false;
  /**
   * Staged backend copies per plugin name. Each load copies the plugin dir to
   * a unique path so Node ESM (which caches by file URL, including transitive
   * sibling imports) evaluates the latest on-disk code without a reboot.
   */
  private backendStageDirs = new Map<string, string>();
  private loadSeq = 0;

  constructor(
    pluginsDir: string,
    prisma: PrismaClient,
    logger: Logger,
    wsGateway: WebSocketGateway,
    fastify: FastifyInstance,
    options: { hotReload?: boolean } = {},
  ) {
    this.pluginsDir = pluginsDir;
    this.prisma = prisma;
    this.logger = logger.child({ component: 'PluginLoader' });
    this.wsGateway = wsGateway;
    this.fastify = fastify;
    this.registry = new PluginRegistry();
    this.eventEmitter = new EventEmitter();
    this.hotReloadEnabled = process.env.NODE_ENV === 'production' ? false : (options.hotReload ?? true);
    this.eventEmitter.setMaxListeners(100);
  }

  /**
   * Initialize plugin system
   */
  async initialize(): Promise<void> {
    this.logger.info('Initializing plugin system');

    // Ensure plugins directory exists
    try {
      await fs.mkdir(this.pluginsDir, { recursive: true });
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'PluginLoader',
        message: `Failed to create plugins directory: ${describeError(error)}`,
        stack: error instanceof Error ? error.stack : undefined,
        metadata: { pluginsDir: this.pluginsDir },
      }).catch(() => {});
      this.logger.error({ error: error.message }, 'Failed to create plugins directory');
      throw error;
    }

    // Catch-all for /api/plugins/:name/* must exist before listen() so
    // marketplace installs can attach handlers without Fastify.route().
    await this.ensureDispatcher();

    // Discover and load plugins (with dependency ordering)
    await this.discoverPlugins();

    // Enable hot-reload if configured
    if (this.hotReloadEnabled) {
      this.enableHotReload();
    }

    this.logger.info({ count: this.registry.count() }, 'Plugin system initialized');
  }

  private async ensureDispatcher(): Promise<void> {
    if (this.dispatcherRegistered) return;
    // Lazy import: session-user pulls in better-auth, whose module-load checks
    // (BETTER_AUTH_SECRET) must not run for tools that only import the loader.
    const { resolveSessionUser } = await import('../lib/session-user.js');
    registerPluginRouteDispatcher(this.fastify, this.routeTable, {
      authenticate: (this.fastify as any).authenticate,
      // Non-replying session resolution for config.auth:'optional' routes.
      resolveUser: (request) => resolveSessionUser(request),
      // Live grants — the dispatcher re-checks routes.public per request so
      // revoking the grant immediately re-secures public/optional routes.
      permissionsProvider: (name) => this.getEffectivePermissions(name),
    });
    this.dispatcherRegistered = true;
  }

  /**
   * Discover plugins from filesystem.
   * Three-pass approach:
   *   1. Read all manifests
   *   2. Validate dependencies & topological sort
   *   3. Load plugins in dependency order
   */
  async discoverPlugins(): Promise<void> {
    this.logger.info('Discovering plugins');

    try {
      const entries = await fs.readdir(this.pluginsDir, { withFileTypes: true });
      // Skip hidden dirs (`.backups`, `.staging`) — they are install plumbing,
      // not plugins, and have no plugin.json.
      const pluginDirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));

      // ── Pass 1: Read all manifests ──────────────────────────────────────
      const manifestEntries: { dirName: string; pluginPath: string; manifest: PluginManifest }[] = [];

      for (const dir of pluginDirs) {
        const pluginPath = path.join(this.pluginsDir, dir.name);
        const manifestPath = path.join(pluginPath, 'plugin.json');

        try {
          const manifestData = await fs.readFile(manifestPath, 'utf-8');
          const manifest = validateManifest(JSON.parse(manifestData)) as PluginManifest;

          // Check version compatibility early
          if (!isVersionCompatible(manifest.catalystVersion, CATALYST_VERSION)) {
            this.logger.warn(
              { plugin: manifest.name, required: manifest.catalystVersion, current: CATALYST_VERSION },
              'Plugin version incompatible, skipping',
            );
            continue;
          }

          manifestEntries.push({ dirName: dir.name, pluginPath, manifest });
        } catch (error: any) {
          captureSystemError({
            level: 'warn',
            component: 'PluginLoader',
            message: `Failed to read/validate plugin manifest: ${describeError(error)}`,
            stack: error?.stack,
            metadata: { plugin: dir.name },
          }).catch(() => {});
          this.logger.warn(
            { plugin: dir.name, error: error.message },
            'Failed to read/validate plugin manifest, skipping',
          );
        }
      }

      if (manifestEntries.length === 0) {
        this.logger.info('No valid plugins found');
        return;
      }

      // ── Pass 2: Validate dependencies ───────────────────────────────────
      const pluginNames = manifestEntries.map((m) => m.manifest.name);
      const pluginVersions = new Map(manifestEntries.map((m) => [m.manifest.name, m.manifest.version]));

      for (const { manifest } of manifestEntries) {
        const result = validateDependencies(manifest.dependencies, pluginNames, pluginVersions);
        if (!result.valid) {
          for (const err of result.errors) {
            captureSystemError({
              level: 'error',
              component: 'PluginLoader',
              message: `Dependency validation error: ${err}`,
              metadata: { plugin: manifest.name, error: err },
            }).catch(() => {});
            this.logger.error({ plugin: manifest.name, error: err }, 'Dependency validation error');
          }
        }
      }

      // ── Pass 3: Topological sort & load in order ────────────────────────
      const sorted = this.topologicalSort(manifestEntries);

      for (const { pluginPath } of sorted) {
        await this.loadPlugin(pluginPath);
      }

      this.logger.info({ discovered: pluginDirs.length, loaded: sorted.length }, 'Plugin discovery complete');
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'PluginLoader',
        message: `Plugin discovery failed: ${describeError(error)}`,
        stack: error?.stack,
      }).catch(() => {});
      this.logger.error({ error: error.message }, 'Plugin discovery failed');
    }
  }

  /**
   * Topological sort of plugins based on dependency graph.
   * Uses Kahn's algorithm with cycle detection.
   */
  private topologicalSort(
    entries: { dirName: string; pluginPath: string; manifest: PluginManifest }[],
  ): typeof entries {
    const nameToEntry = new Map(entries.map((e) => [e.manifest.name, e]));
    const inDegree = new Map<string, number>();
    const dependents = new Map<string, string[]>(); // depName → plugins that depend on it

    // Initialize
    for (const { manifest } of entries) {
      inDegree.set(manifest.name, 0);
      dependents.set(manifest.name, []);
    }

    // Build graph: for each dependency, edge goes from dep → dependent
    for (const { manifest } of entries) {
      const deps = manifest.dependencies || {};
      for (const dep of Object.keys(deps)) {
        if (nameToEntry.has(dep)) {
          // dep must come before manifest.name
          inDegree.set(manifest.name, (inDegree.get(manifest.name) || 0) + 1);
          dependents.get(dep)?.push(manifest.name);
        }
      }
    }

    // Kahn's algorithm
    const queue: string[] = [];
    for (const [name, degree] of inDegree) {
      if (degree === 0) queue.push(name);
    }

    const sorted: string[] = [];
    while (queue.length > 0) {
      const name = queue.shift();
      if (!name) break;
      sorted.push(name);

      for (const dependent of dependents.get(name) || []) {
        const newDegree = (inDegree.get(dependent) || 1) - 1;
        inDegree.set(dependent, newDegree);
        if (newDegree === 0) {
          queue.push(dependent);
        }
      }
    }

    // Detect circular dependencies
    if (sorted.length !== entries.length) {
      const missing = entries.filter((e) => !sorted.includes(e.manifest.name));
      const cyclePlugins = missing.map((e) => e.manifest.name).join(', ');
      captureSystemError({
        level: 'error',
        component: 'PluginLoader',
        message: `Circular dependency detected in plugins: ${cyclePlugins}`,
        metadata: { plugins: cyclePlugins },
      }).catch(() => {});
      this.logger.error(
        { plugins: cyclePlugins },
        'Circular dependency detected in plugins — loading partial order',
      );
      // Add remaining plugins that weren't sorted (they participate in cycles)
      for (const e of missing) {
        sorted.push(e.manifest.name);
      }
    }

    return sorted.map((name) => nameToEntry.get(name) as typeof entries[number]).filter(Boolean);
  }

  /**
   * Resolve a plugin directory and refuse anything outside pluginsDir.
   */
  private resolvePluginDir(pluginPath: string): string {
    const pluginName = path.basename(pluginPath);
    const resolvedPath = path.resolve(pluginPath);
    const canonicalBase = path.resolve(this.pluginsDir);
    const rel = path.relative(canonicalBase, resolvedPath);
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      throw new Error(`Plugin path escapes plugins directory: ${pluginName}`);
    }
    return resolvedPath;
  }

  private backendStageRoot(): string {
    return path.join(this.pluginsDir, '.cache', 'backend');
  }

  /**
   * Copy a plugin dir to a unique staged path for ESM import. Node caches ESM
   * by file URL, so re-importing the same path returns stale code (including
   * transitive sibling imports like `./sync-engine.js`). A fresh path forces
   * a fresh evaluation of the latest on-disk code without rebooting the panel.
   */
  private async stageBackendForImport(pluginName: string, resolvedPath: string): Promise<string> {
    const stagedDir = path.join(
      this.backendStageRoot(),
      `${pluginName}-${Date.now()}-${(this.loadSeq++).toString(36)}`,
    );
    await fs.mkdir(path.dirname(stagedDir), { recursive: true });
    await fs.cp(resolvedPath, stagedDir, {
      recursive: true,
      force: true,
      dereference: false,
      filter: (src) => {
        const rel = path.relative(resolvedPath, src);
        if (!rel) return true;
        // Never copy install plumbing or prior stage output.
        return !rel.split(path.sep).some((seg) => seg === '.cache' || seg === '.staging' || seg === '.backups' || seg === 'node_modules' || seg === '.git');
      },
    });
    this.backendStageDirs.set(pluginName, stagedDir);
    return stagedDir;
  }

  private async cleanupBackendStage(pluginName: string): Promise<void> {
    const stagedDir = this.backendStageDirs.get(pluginName);
    if (!stagedDir) return;
    this.backendStageDirs.delete(pluginName);
    await fs.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Path of the isolated-runtime worker entry for the current build.
   *
   * Compiled builds ship `runtime/worker.js`; a TypeScript dev run (tsx,
   * vitest) only has `runtime/worker.ts` and relies on the loader hook.
   */
  private static resolveWorkerEntry(): string {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const compiled = path.join(here, 'runtime', 'worker.js');
    return existsSync(compiled) ? compiled : path.join(here, 'runtime', 'worker.ts');
  }

  /**
   * Load a plugin from directory
   */
  async loadPlugin(pluginPath: string): Promise<void> {
    const pluginName = path.basename(pluginPath);
    const resolvedPath = this.resolvePluginDir(pluginPath);
    this.logger.info({ plugin: pluginName }, 'Loading plugin');

    try {
      // Read manifest
      const manifestPath = path.join(resolvedPath, 'plugin.json');
      const manifestData = await fs.readFile(manifestPath, 'utf-8');
      const manifest = validateManifest(JSON.parse(manifestData)) as PluginManifest;

      // Isolated plugins run in a worker thread with an empty environment and a
      // bounded heap; every panel interaction is a permission-checked call back
      // into the host (#448). A manifest that asks for isolation but ships no
      // backend entry has nothing to isolate and loads as a frontend-only
      // plugin.
      if (manifest.runtime === 'isolated' && !manifest.backend?.entry) {
        this.logger.info(
          { plugin: manifest.name },
          'Plugin declares runtime="isolated" without backend code; nothing to isolate',
        );
      }

      // Check version compatibility
      if (!isVersionCompatible(manifest.catalystVersion, CATALYST_VERSION)) {
        throw new Error(
          `Plugin requires Catalyst ${manifest.catalystVersion}, but running ${CATALYST_VERSION}`,
        );
      }

      // Check if plugin already loaded
      if (this.registry.has(manifest.name)) {
        this.logger.warn({ plugin: manifest.name }, 'Plugin already loaded, skipping');
        return;
      }

      // Create plugin instance with enabled ref for route lifecycle
      const enabledRef = { value: false };

      const loadedPlugin: LoadedPlugin = {
        manifest,
        status: 'loading' as PluginStatus,
        routes: [],
        middlewares: [],
        wsHandlers: new Map(),
        tasks: new Map(),
        eventHandlers: new Map(),
        context: {} as any,
        enabledRef,
        originalHandlers: new Map(),
      };

      // Snapshot original config schema before any mutations
      const originalConfig = manifest.config ? JSON.parse(JSON.stringify(manifest.config)) : undefined;

      // Persist to database FIRST (before creating context).
      // On create: store schema (for first-run admin UI). On update: keep stored values,
      // only bump version — then rehydrate runtime values below.
      const existingRow = await this.prisma.plugin.findUnique({
        where: { name: manifest.name },
        select: {
          config: true,
          enabled: true,
          grantedPermissions: true,
          version: true,
          safetyAcceptedAt: true,
          safetyDisclaimerVersion: true,
          safetyAcceptedPluginVersion: true,
          safetyAcceptedPermissions: true,
        },
      });

      await this.prisma.plugin.upsert({
        where: { name: manifest.name },
        create: {
          name: manifest.name,
          version: manifest.version,
          enabled: false,
          config: encryptPluginConfigSecrets(
            originalConfig,
            buildRuntimeConfig(originalConfig as Record<string, unknown> | undefined, undefined),
          ) as any,
        },
        update: {
          version: manifest.version,
        },
      });

      // Rehydrate: merge DB-persisted plain values over schema defaults so
      // getConfig() returns runtime values (and admin-set values survive restart).
      // Password-typed fields are decrypted for the runtime manifest only.
      const storedConfigRaw =
        (existingRow?.config as Record<string, unknown> | null) ||
        undefined;
      const storedConfig =
        decryptPluginConfigSecrets(originalConfig, storedConfigRaw) ||
        undefined;
      const runtimeConfig = buildRuntimeConfig(
        originalConfig as Record<string, unknown> | undefined,
        storedConfig,
      );
      manifest.config = runtimeConfig as any;

      // If the DB still holds leftover schema objects (first load before any setConfig),
      // rewrite it to plain runtime values so subsequent restarts stay clean.
      // Use the same narrow schema detector as buildRuntimeConfig so legitimate
      // object values like { type: 'incident', description: 'Sev1' } are not "normalized" away.
      // Legacy plaintext plugin secrets are encrypted during the same rewrite.
      const needsNormalize =
        !existingRow ||
        pluginConfigHasPlaintextSecret(originalConfig, storedConfigRaw) ||
        Object.entries((existingRow.config as Record<string, unknown>) || {}).some(([key, v]) => {
          const declared = getDeclaredFieldType(
            (originalConfig as Record<string, unknown> | undefined)?.[key],
          );
          return isStoredSchemaPollution(v, declared);
        });
      if (needsNormalize) {
        await this.prisma.plugin.update({
          where: { name: manifest.name },
          data: {
            config: encryptPluginConfigSecrets(originalConfig, runtimeConfig) as any,
          },
        }).catch(() => {});
      }

      // Create plugin context (pass registry for RPC support).
      // Effective grants: admin-controlled list persisted in the Plugin row.
      // Null/absent ⇒ all manifest-declared permissions are granted. The
      // provider is consulted live on every permission check, so revocations
      // via setEffectivePermissions() apply immediately.
      const declaredPermissions = normalizePermissionList(manifest.permissions || []);
      const storedGrants = Array.isArray(existingRow?.grantedPermissions)
        ? normalizePermissionList(existingRow.grantedPermissions as unknown[])
        : null;
      const effectiveGrants = storedGrants ?? [...declaredPermissions];
      this.effectiveGrants.set(manifest.name, effectiveGrants);

      const context = createPluginContext(
        manifest,
        originalConfig,
        this.prisma,
        this.logger,
        this.wsGateway,
        loadedPlugin.routes,
        loadedPlugin.middlewares,
        loadedPlugin.wsHandlers,
        loadedPlugin.tasks,
        loadedPlugin.eventHandlers,
        this.eventEmitter,
        (this.fastify as any).authenticate,
        this.registry,
        () => this.effectiveGrants.get(manifest.name) ?? [],
        (this.fastify as any).fileTunnel,
        await getInstallId(this.prisma),
      );

      loadedPlugin.context = context;
      loadedPlugin.resolvedPath = resolvedPath;

      // Consent gate: only execute plugin code (import/onLoad) when the DB row
      // is enabled AND consent is satisfied (or grandfathered). Otherwise
      // register inert (status disabled, no backend) so enablePlugin can
      // activate it after the admin accepts the disclaimer.
      const consent = consentStateFor(manifest, existingRow);
      const grandfathered =
        !!existingRow &&
        existingRow.enabled === true &&
        !existingRow.safetyAcceptedAt &&
        existingRow.version === manifest.version;
      const shouldActivate =
        !!existingRow &&
        existingRow.enabled === true &&
        (!consent.consentRequired || grandfathered);

      if (shouldActivate) {
        await this.activatePlugin(loadedPlugin, resolvedPath);
      } else {
        loadedPlugin.status = 'disabled' as PluginStatus;
      }

      // Fail-closed UI accuracy: a previously-consented plugin whose
      // version/permissions changed can no longer auto-start — reflect that in
      // the DB so the panel shows it disabled. Grandfathered (never-accepted)
      // plugins are left enabled so server.ts backfill can record acceptance.
      if (
        !!existingRow &&
        existingRow.enabled === true &&
        existingRow.safetyAcceptedAt &&
        consent.consentRequired
      ) {
        await this.prisma.plugin
          .update({ where: { name: manifest.name }, data: { enabled: false, enabledAt: null } })
          .catch(() => {});
        this.logger.warn(
          { plugin: manifest.name, reason: consent.reason },
          'Previously-enabled plugin requires re-consent; disabled',
        );
      }

      this.registry.register(loadedPlugin);
      this.logger.info({ plugin: manifest.name, activated: shouldActivate }, 'Plugin loaded');
    } catch (error: any) {
      // activatePlugin owns staged-dir cleanup on its own failures; this is a
      // redundant safety net for failures before/around activation.
      await this.cleanupBackendStage(pluginName).catch(() => {});
      captureSystemError({
        level: 'error',
        component: 'PluginLoader',
        message: `Failed to load plugin: ${describeError(error)}`,
        stack: error?.stack,
        metadata: { plugin: pluginName },
      }).catch(() => {});
      this.logger.error({ plugin: pluginName, error: error.message }, 'Failed to load plugin');
      this.routeTable.removePlugin(pluginName);

      // Register as error state
      const errorPlugin: LoadedPlugin = {
        manifest: { name: pluginName } as PluginManifest,
        status: 'error' as PluginStatus,
        routes: [],
        middlewares: [],
        wsHandlers: new Map(),
        tasks: new Map(),
        eventHandlers: new Map(),
        context: {} as any,
        error,
        enabledRef: { value: false },
      };
      this.registry.register(errorPlugin);
    }
  }

  /**
   * Current effective permission grants for a plugin (empty array if not loaded).
   */
  getEffectivePermissions(name: string): string[] {
    return this.effectiveGrants.get(name) ?? [];
  }

  /** Plugins root directory (used by marketplace install paths). */
  getPluginsDir(): string {
    return this.pluginsDir;
  }

  /**
   * Discover and load a single freshly-installed plugin without restarting
   * the panel. Routes register immediately (gated by enabledRef as usual).
   *
   * Marketplace updates replace the on-disk copy of a plugin that is already
   * in the registry — `loadPlugin` would no-op in that case, so we reload.
   */
  async discoverSingle(name: string): Promise<void> {
    if (this.registry.has(name)) {
      await this.reloadPlugin(name);
      return;
    }
    await this.loadPlugin(this.resolvePluginDir(path.join(this.pluginsDir, name)));
  }

  /**
   * Replace the live effective grants for a plugin. Applies immediately —
   * every subsequent DB/RPC permission check inside the plugin consults the
   * new list. Callers must have validated grants against the manifest.
   */
  setEffectivePermissions(name: string, grants: string[]): void {
    this.effectiveGrants.set(name, normalizePermissionList(grants));
  }

  /**
   * Import the backend, run onLoad, wrap+register routes, set status 'loaded'.
   * Idempotent (no-op if backend already imported). Throws on failure after
   * cleaning up the staged ESM copy. Does NOT register in the PluginRegistry —
   * the caller (loadPlugin/enablePlugin) owns that.
   */
  private async activatePlugin(plugin: LoadedPlugin, resolvedPath: string): Promise<void> {
    if (plugin.backend) return; // idempotent — already activated
    const manifest = plugin.manifest;
    let stagedFor: string | null = null;
    try {
      if (manifest.backend?.entry) {
        const requestedEntry = path.resolve(resolvedPath, manifest.backend.entry);
        // Prevent path traversal via manifest.backend.entry
        const canonicalPluginPath = path.resolve(resolvedPath);
        if (
          !requestedEntry.startsWith(canonicalPluginPath + path.sep) &&
          requestedEntry !== canonicalPluginPath
        ) {
          throw new Error(`Backend entry path escapes plugin directory: ${manifest.backend.entry}`);
        }
        const entryRel = path.relative(canonicalPluginPath, requestedEntry);
        // Stage to a unique dir so ESM re-evaluates latest code (incl. sibling
        // imports). Same-path re-import would return the stale cached module.
        const stagedRoot = await this.stageBackendForImport(manifest.name, resolvedPath);
        stagedFor = manifest.name;
        const backendPath = path.resolve(stagedRoot, entryRel);
        const backendUrl = `${pathToFileURL(backendPath).href}?reload=${Date.now()}-${this.loadSeq}`;

        if (manifest.runtime === 'isolated') {
          // Worker runtime: plugin code runs outside this process. Registration
          // calls (routes, tasks, events, …) keep their callbacks in the worker
          // and the host installs proxies that invoke them.
          const hostRef: { current: PluginWorkerHost | null } = { current: null };
          const dispatch = createIsolatedDispatcher({
            context: plugin.context,
            hostRef,
            logger: this.logger,
          });
          const host = new PluginWorkerHost(
            manifest,
            PluginLoader.resolveWorkerEntry(),
            backendPath,
            {
              dispatch,
              onCrash: (error) => {
                plugin.status = 'error' as PluginStatus;
                plugin.error = error;
                this.logger.error({ plugin: manifest.name, err: error }, 'Isolated plugin crashed');
              },
            },
          );
          hostRef.current = host;
          await host.start();
          plugin.workerHost = host;
          // Marks the plugin as activated for the idempotency check below and
          // for enable/disable lifecycle calls.
          plugin.backend = {} as any;
        } else {
          // Full-process trust: this import evaluates plugin code inside the
          // panel's own Node process, so it inherits DATABASE_URL, the auth
          // secrets and every native module. The manifest's capability grants
          // are enforced by the host at the API boundary and cannot constrain
          // it — the install and enable flows disclose exactly that
          // (plugins/trust.ts). Manifest `runtime: "isolated"` opts into the
          // worker runtime above instead.
          const backendModule = await import(backendUrl);
          plugin.backend = backendModule.default || backendModule;

          // Call onLoad lifecycle hook
          if (plugin.backend?.onLoad) {
            await plugin.backend.onLoad(plugin.context);
          }
        }
      }

      // ── Apply middleware wrapping to all routes ─────────────────────────
      const globalMiddlewares = plugin.middlewares.filter((m) => m.scope === 'global');

      for (const route of plugin.routes) {
        const originalHandler = route.handler;
        const routeKey = `${route.method}:${route.url}`;

        // Store original handler for potential future use
        if (plugin.originalHandlers) {
          plugin.originalHandlers.set(routeKey, originalHandler);
        }

        // Build wrapped handler: middleware chain → enabled check → original handler
        const coreHandler = async (request: FastifyRequest, reply: FastifyReply) => {
          // Run global middleware chain
          for (const mw of globalMiddlewares) {
            try {
              await runMiddleware(mw.handler, request, reply);
            } catch (err: any) {
              return reply.status(500).send({
                success: false,
                error: 'Middleware error',
                details: err.message,
              });
            }
            // If middleware already sent a reply, stop processing
            if (reply.sent) return reply;
          }

          // Check if plugin is enabled
          if (!plugin.enabledRef?.value) {
            return reply.status(503).send({
              success: false,
              error: 'Plugin is disabled',
            });
          }

          // Call original handler
          return (originalHandler as Function)(request, reply);
        };

        // Wrap with request gate for timeout, heap-pressure observation, and concurrency limits
        const gateConfig = {
          ...DEFAULT_GATE_CONFIG,
          pluginName: manifest.name,
          requestTimeoutMs: manifest.config?.requestTimeoutMs?.default ?? DEFAULT_GATE_CONFIG.requestTimeoutMs,
          memoryLimitMb: manifest.config?.memoryLimitMb?.default ?? DEFAULT_GATE_CONFIG.memoryLimitMb,
          maxConcurrentRequests: manifest.config?.maxConcurrentRequests?.default ?? DEFAULT_GATE_CONFIG.maxConcurrentRequests,
        };
        route.handler = createGatedHandler(gateConfig, coreHandler);

        // registerRoute() in context.ts already prefixes with /api/plugins/{name}/…
        // Do NOT prefix again here — that produced /api/plugins/{name}/api/plugins/{name}/…
        // Fastify cannot add routes after listen(); the catch-all dispatcher
        // (registered in initialize()) forwards to these handlers instead.
        this.routeTable.register(manifest.name, route);
      }

      plugin.status = 'loaded' as PluginStatus;
      plugin.loadedAt = new Date();
    } catch (error) {
      if (stagedFor) await this.cleanupBackendStage(stagedFor).catch(() => {});
      throw error;
    }
  }

  /**
   * Enable a plugin
   */
  async enablePlugin(name: string): Promise<void> {
    const plugin = this.registry.get(name);
    if (!plugin) {
      throw new Error(`Plugin ${name} not found`);
    }

    if (plugin.status === 'enabled') {
      this.logger.warn({ plugin: name }, 'Plugin already enabled');
      return;
    }

    if (plugin.status === 'error') {
      throw new Error(`Cannot enable plugin in error state: ${plugin.error?.message}`);
    }

    // Consent gate BEFORE any import/activation: throws cleanly without
    // marking the plugin error-state (it is legitimately pending consent).
    const consentRow = await this.prisma.plugin.findUnique({
      where: { name },
      select: CONSENT_SELECT,
    });
    const consent = consentStateFor(plugin.manifest, consentRow);
    if (consent.consentRequired) {
      throw new PluginConsentRequiredError(consent.reason ?? 'never_accepted');
    }

    this.logger.info({ plugin: name }, 'Enabling plugin');

    try {
      // Activate an inert plugin (import + onLoad + routes) before onEnable.
      // Frontend-only plugins skip this (no backend entry); already-active
      // plugins skip it (activatePlugin is idempotent on plugin.backend).
      if (!plugin.backend && plugin.manifest.backend?.entry && plugin.resolvedPath) {
        await this.activatePlugin(plugin, plugin.resolvedPath);
      }
      // Toggle the enabled ref so routes become active
      if (plugin.enabledRef) {
        plugin.enabledRef.value = true;
      }
      // Gate flag for Fastify routes that cannot be unregistered
      setPluginGateEnabled(name, true);

      // Call onEnable lifecycle hook (legacy or isolated)
      if (plugin.workerHost) {
        await plugin.workerHost.callMethod('onEnable', [], 30000);
      } else if (plugin.backend?.onEnable) {
        await plugin.backend.onEnable(plugin.context);
      }

      // Update status
      plugin.status = 'enabled' as PluginStatus;
      plugin.enabledAt = new Date();
      this.registry.updateStatus(name, 'enabled' as PluginStatus);

      // Update database
      await this.prisma.plugin.update({
        where: { name },
        data: { enabled: true, enabledAt: new Date() },
      });

      this.logger.info({ plugin: name }, 'Plugin enabled successfully');
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'PluginLoader',
        message: `Failed to enable plugin: ${describeError(error)}`,
        stack: error?.stack,
        metadata: { plugin: name },
      }).catch(() => {});
      this.logger.error({ plugin: name, error: error.message }, 'Failed to enable plugin');
      plugin.status = 'error' as PluginStatus;
      plugin.error = error;
      // Re-disable the ref on error
      if (plugin.enabledRef) {
        plugin.enabledRef.value = false;
      }
      setPluginGateEnabled(name, false);
      // Activation can fail partway through the route loop, leaving a subset
      // of inert (503) routes in the table. Drop them so a retry starts clean.
      this.routeTable.removePlugin(name);
      throw error;
    }
  }

  /**
   * Disable a plugin - routes return 503, tasks stopped, events cleaned
   */
  async disablePlugin(name: string, options: { persist?: boolean } = {}): Promise<void> {
    // Only an explicit admin disable records `enabled=false`. Internal
    // teardown (unload on shutdown/reload) must leave the stored state alone,
    // or every graceful restart would disable all plugins.
    const persist = options.persist ?? true;
    const plugin = this.registry.get(name);
    if (!plugin) {
      throw new Error(`Plugin ${name} not found`);
    }

    if (plugin.status !== 'enabled') {
      this.logger.warn({ plugin: name }, 'Plugin not enabled');
      return;
    }

    this.logger.info({ plugin: name }, 'Disabling plugin');

    try {
      // Toggle the enabled ref so routes return 503
      if (plugin.enabledRef) {
        plugin.enabledRef.value = false;
      }
      // Deny gated handlers (Fastify cannot remove routes cleanly)
      setPluginGateEnabled(name, false);

      // Call onDisable lifecycle hook (legacy or isolated)
      if (plugin.workerHost) {
        await plugin.workerHost.callMethod('onDisable', [], 30000);
      } else if (plugin.backend?.onDisable) {
        await plugin.backend.onDisable(plugin.context);
      }

      // Stop scheduled tasks and clear so re-enable can re-register cleanly
      for (const [taskId, task] of plugin.tasks) {
        if (task.job) {
          try {
            task.job.stop();
          } catch {
            /* ignore */
          }
        }
        this.logger.debug({ plugin: name, taskId }, 'Stopped plugin task');
      }
      plugin.tasks.clear();

      // Unregister plugin WebSocket handlers from gateway
      if (this.wsGateway.unregisterPluginWsHandlers) {
        this.wsGateway.unregisterPluginWsHandlers(name);
      }

      // Update status
      plugin.status = 'disabled' as PluginStatus;
      this.registry.updateStatus(name, 'disabled' as PluginStatus);

      if (persist) {
        await this.prisma.plugin.update({
          where: { name },
          data: { enabled: false, enabledAt: null },
        });
      }

      this.logger.info({ plugin: name }, 'Plugin disabled successfully');
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'PluginLoader',
        message: `Failed to disable plugin: ${describeError(error)}`,
        stack: error?.stack,
        metadata: { plugin: name },
      }).catch(() => {});
      this.logger.error({ plugin: name, error: error.message }, 'Failed to disable plugin');
      throw error;
    }
  }

  /**
   * Unload a plugin completely
   */
  async unloadPlugin(name: string): Promise<void> {
    const plugin = this.registry.get(name);
    if (!plugin) {
      throw new Error(`Plugin ${name} not found`);
    }

    this.logger.info({ plugin: name }, 'Unloading plugin');

    try {
      // Tear down live state only; the stored enabled flag is the admin's
      // choice and must survive shutdown and reload.
      if (plugin.status === 'enabled') {
        await this.disablePlugin(name, { persist: false });
      }

      // Call onUnload lifecycle hook (legacy or isolated)
      if (plugin.workerHost) {
        await plugin.workerHost.callMethod('onUnload', [], 30000).catch(() => {});
        await plugin.workerHost.terminate();
      } else if (plugin.backend?.onUnload) {
        await plugin.backend.onUnload(plugin.context);
      }

      // Remove event listeners
      for (const [event, handlers] of plugin.eventHandlers) {
        for (const handler of handlers) {
          this.eventEmitter.removeListener(event, handler);
        }
      }

      // Stop and remove tasks
      for (const task of plugin.tasks.values()) {
        if (task.job) {
          task.job.stop();
          task.job.destroy();
        }
      }
      plugin.tasks.clear();

      // Unregister plugin WebSocket handlers
      if (this.wsGateway.unregisterPluginWsHandlers) {
        this.wsGateway.unregisterPluginWsHandlers(name);
      }

      // Remove exposed RPC APIs
      this.registry.removeExposedApis(name);

      // Drop live grants entry (re-seeded from DB on next load)
      this.effectiveGrants.delete(name);

      // Drop dispatched handlers so a later install/reload can rebind them.
      this.routeTable.removePlugin(name);
      setPluginGateEnabled(name, false);
      if (plugin.enabledRef) {
        plugin.enabledRef.value = false;
      }

      // Clear original handlers
      plugin.originalHandlers?.clear();

      // Unregister from registry
      this.registry.unregister(name);

      this.logger.info({ plugin: name }, 'Plugin unloaded successfully');
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'PluginLoader',
        message: `Failed to unload plugin: ${describeError(error)}`,
        stack: error?.stack,
        metadata: { plugin: name },
      }).catch(() => {});
      this.logger.error({ plugin: name, error: error.message }, 'Failed to unload plugin');
      throw error;
    } finally {
      // Always drop the staged ESM copy so reloads never reuse stale code.
      await this.cleanupBackendStage(name).catch(() => {});
    }
  }

  /**
   * Reload a plugin (hot-reload) without rebooting the panel. Unload drops
   * routes/tasks/sockets from the live process, then load re-reads plugin.json
   * and re-imports the backend from a fresh staged copy.
   */
  async reloadPlugin(name: string): Promise<void> {
    if (!isValidPluginName(name)) {
      throw new Error(`Invalid plugin name: ${name}`);
    }
    this.logger.info({ plugin: name }, 'Reloading plugin');

    const plugin = this.registry.get(name);
    if (!plugin) {
      throw new Error(`Plugin ${name} not found`);
    }

    const wasEnabled = plugin.status === 'enabled';
    const pluginPath = this.resolvePluginDir(path.join(this.pluginsDir, name));

    // Unload drops live routes/tasks/sockets and removes the staged ESM copy,
    // so the load below evaluates the latest on-disk code (no reboot needed).
    await this.unloadPlugin(name);

    // Load plugin again
    await this.loadPlugin(pluginPath);

    // Re-enable if it was enabled before. A version/permission bump during
    // the update now requires re-consent: enablePlugin throws
    // PluginConsentRequiredError, which we handle by leaving the freshly-loaded
    // (inert) copy disabled rather than propagating a hard failure.
    if (wasEnabled) {
      try {
        await this.enablePlugin(name);
      } catch (error) {
        if (error instanceof PluginConsentRequiredError) {
          await this.prisma.plugin
            .update({ where: { name }, data: { enabled: false, enabledAt: null } })
            .catch(() => {});
          this.logger.warn(
            { plugin: name, reason: error.reason },
            'Plugin update requires re-consent; left disabled',
          );
        } else {
          throw error;
        }
      }
    }

    this.logger.info({ plugin: name }, 'Plugin reloaded successfully');
  }

  /**
   * Enable hot-reload
   */
  enableHotReload(): void {
    this.logger.info('Enabling plugin hot-reload');

    this.watcher = watch(this.pluginsDir, {
      persistent: true,
      ignoreInitial: true,
      depth: 2,
      // `.backups` / `.staging` are install plumbing, not plugins.
      ignored: (watchedPath: string) =>
        path.relative(this.pluginsDir, watchedPath).split(path.sep).some((seg) => seg.startsWith('.')),
    });

    this.watcher.on('change', async (filePath) => {
      // Robust path extraction - use path.dirname and get the plugin directory name
      const pluginPath = path.dirname(filePath);
      const pluginName = path.basename(pluginPath);

      // Fallback: if basename doesn't look like a valid plugin name, try second-to-last segment
      if (!/^[a-z0-9-]+$/i.test(pluginName)) {
        const pathParts = pluginPath.split(path.sep);
        if (pathParts.length >= 2) {
          this.logger.debug(
            { pluginPath, pluginName },
            'Using path basename for plugin identification',
          );
        }
      }

      if (!this.registry.has(pluginName)) return;

      // Debounce: clear existing timer and set new one
      const existing = this.hotReloadDebounceTimers.get(pluginName);
      if (existing) clearTimeout(existing);

      const timer = setTimeout(async () => {
        this.hotReloadDebounceTimers.delete(pluginName);
        this.logger.info({ plugin: pluginName, file: filePath }, 'Plugin file changed, reloading');

        try {
          await this.reloadPlugin(pluginName);
        } catch (error: any) {
          captureSystemError({
            level: 'warn',
            component: 'PluginLoader',
            message: `Hot-reload failed: ${describeError(error)}`,
            stack: error?.stack,
            metadata: { plugin: pluginName, file: filePath },
          }).catch(() => {});
          this.logger.warn({ plugin: pluginName, error: error.message }, 'Hot-reload failed');
        }
      }, this.HOT_RELOAD_DEBOUNCE_MS);

      this.hotReloadDebounceTimers.set(pluginName, timer);
    });
  }

  /**
   * Disable hot-reload
   */
  disableHotReload(): void {
    if (this.watcher) {
      void this.watcher.close();
      this.watcher = undefined;
      this.logger.info('Hot-reload disabled');
    }
  }

  /**
   * Get registry
   */
  /**
   * Emit a host lifecycle event to all loaded plugins' event bus.
   * Used by core routes (power, admin) so plugins can react to server/user changes.
   */
  emitHostEvent(event: string, data: any): void {
    this.eventEmitter.emit(event, data);
    this.logger.debug({ event }, 'Host event emitted to plugins');
  }

  getRegistry(): PluginRegistry {
    return this.registry;
  }

  /**
   * Shutdown plugin system
   */
  async shutdown(): Promise<void> {
    this.logger.info('Shutting down plugin system');

    this.disableHotReload();

    // Unload all plugins
    const plugins = this.registry.getAll();
    for (const plugin of plugins) {
      try {
        await this.unloadPlugin(plugin.manifest.name);
      } catch (error: any) {
        captureSystemError({
          level: 'error',
          component: 'PluginLoader',
          message: `Error unloading plugin during shutdown: ${describeError(error)}`,
          stack: error instanceof Error ? error.stack : undefined,
          metadata: { plugin: plugin.manifest.name },
        }).catch(() => {});
        this.logger.error(
          { plugin: plugin.manifest.name, error: error.message },
          'Error unloading plugin during shutdown',
        );
      }
    }

    this.registry.clear();
    // Best-effort removal of staged ESM copies (per-plugin cleanup in
    // unloadPlugin already handles the normal path).
    await fs.rm(this.backendStageRoot(), { recursive: true, force: true }).catch(() => {});
    this.logger.info('Plugin system shut down');
  }
}
