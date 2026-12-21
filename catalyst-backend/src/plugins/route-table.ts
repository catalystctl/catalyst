import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  HTTPMethods,
  RouteOptions,
} from 'fastify';
import { prisma } from '../db.js';
import { hasGrant } from '../lib/permissions.js';
import { requestRbacPrincipal } from '../lib/rbac/request.js';
import { flatPrincipalPermission } from '../lib/rbac/principal.js';
import { canNodeOnTarget, canNodeServersOnTarget, canServer } from '../lib/rbac/check.js';
import { permissionFamily } from '../lib/rbac/vocabulary.js';
import type { Principal, ServerTarget } from '../lib/rbac/types.js';

/**
 * Runtime plugin HTTP routes. Fastify cannot `route()` after listen(), so
 * marketplace installs / reloads register here and a catch-all dispatcher
 * (mounted once at startup) forwards to the matching handler.
 */

export function matchRoutePath(
  pattern: string,
  pathname: string,
): Record<string, string> | null {
  const patternParts = pattern.split('/').filter(Boolean);
  const pathParts = pathname.split('/').filter(Boolean);
  if (patternParts.length !== pathParts.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i++) {
    const part = patternParts[i];
    if (part.startsWith(':') && part.length > 1) {
      params[part.slice(1)] = decodeURIComponent(pathParts[i]);
      continue;
    }
    if (part !== pathParts[i]) return null;
  }
  return params;
}

function methodsOf(route: RouteOptions): string[] {
  const raw = route.method;
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((m) => String(m).toUpperCase());
}

function hookList(value: unknown): Array<(request: FastifyRequest, reply: FastifyReply) => unknown> {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).filter(
    (h): h is (request: FastifyRequest, reply: FastifyReply) => unknown => typeof h === 'function',
  );
}

export class PluginRouteTable {
  private routes = new Map<string, RouteOptions[]>();

  register(pluginName: string, route: RouteOptions): void {
    const list = this.routes.get(pluginName) ?? [];
    list.push(route);
    this.routes.set(pluginName, list);
  }

  removePlugin(pluginName: string): void {
    this.routes.delete(pluginName);
  }

  match(
    pluginName: string,
    method: string,
    pathname: string,
  ): { route: RouteOptions; params: Record<string, string> } | null {
    const list = this.routes.get(pluginName);
    if (!list) return null;
    const methodUpper = method.toUpperCase();
    for (const route of list) {
      if (!methodsOf(route).includes(methodUpper)) continue;
      const params = matchRoutePath(route.url, pathname);
      if (params) return { route, params };
    }
    return null;
  }
}

async function runHooks(
  hooks: Array<(request: FastifyRequest, reply: FastifyReply) => unknown>,
  skip: Function | undefined,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  for (const hook of hooks) {
    if (skip && hook === skip) continue;
    await hook(request, reply);
    if (reply.sent) return false;
  }
  return true;
}

/** Route auth mode a plugin may request via `config.auth` on registerRoute. */
export type PluginRouteAuthMode = 'required' | 'optional' | 'public';

// Route-level auth mode for plugin routes (see PluginRouteAuthMode). Declared
// by plugins in registerRoute({ config: { auth: 'public' } }) and consumed by
// the dispatcher below.
declare module 'fastify' {
  interface FastifyContextConfig {
    auth?: PluginRouteAuthMode | string;
    /** Host-enforced per-caller permission gates (B3-9). */
    requiredPermissions?: string[];
    /**
     * Resolved grant family per requiredPermissions token (design §5.7),
     * stamped at registration by the plugin context. Missing entries fall
     * back to the canonical vocabulary, then to panel scope.
     */
    requiredPermissionFamilies?: Record<string, 'panel' | 'node' | 'server'>;
  }
}

export function routeAuthMode(route: RouteOptions): PluginRouteAuthMode {
  const mode = (route.config as { auth?: unknown } | undefined)?.auth;
  return mode === 'public' || mode === 'optional' ? mode : 'required';
}

export interface PluginRouteDispatcherOptions {
  /** Host auth hook; 401s unauthenticated callers. */
  authenticate?: Function;
  /**
   * Non-replying session resolution for `config.auth: 'optional'` routes —
   * attaches request.user when a valid session exists, stays anonymous
   * otherwise. Carries the resolved RBAC principal when available.
   */
  resolveUser?: (request: FastifyRequest) => Promise<{
    userId: string;
    email: string;
    username: string;
    permissions: string[];
    rbacPrincipal?: Principal;
  } | null>;
  /** Live effective grants for a plugin; `routes.public` unlocks non-required auth modes. */
  permissionsProvider?: (pluginName: string) => string[];
  /**
   * Server-target loader for server-family route tokens (design §5.7).
   * Defaults to a prisma lookup; injectable for tests. Must fail closed:
   * a null target denies the check.
   */
  getServerTarget?: (serverId: string) => Promise<ServerTarget | null>;
}

/**
 * Mount a single catch-all under /api/plugins/:pluginName/*. Must run before
 * listen(). Host routes like /api/plugins/:name/enable stay more specific.
 *
 * Auth: every route is host-authenticated unless the plugin registered it
 * with `config.auth` 'public'/'optional' AND holds the `routes.public` grant
 * (checked live per request, so revoking the grant immediately re-secures
 * the routes).
 */
export function registerPluginRouteDispatcher(
  fastify: FastifyInstance,
  table: PluginRouteTable,
  options: PluginRouteDispatcherOptions = {},
): void {
  const authenticate = options.authenticate ?? (fastify as FastifyInstance & { authenticate?: Function }).authenticate;
  const resolveUser = options.resolveUser;
  const permissionsProvider = options.permissionsProvider;
  const getServerTarget = options.getServerTarget ?? (async (serverId: string): Promise<ServerTarget | null> =>
    prisma.server.findUnique({
      where: { id: serverId },
      select: { id: true, nodeId: true, ownerId: true },
    }));
  const methods: HTTPMethods[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

  fastify.route({
    method: methods,
    url: '/api/plugins/:pluginName/*',
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const pluginName = String((request.params as { pluginName?: string }).pluginName ?? '');
      const splat = String((request.params as { '*': string })['*'] ?? '').replace(/^\/+/, '');
      const pathname = `/api/plugins/${pluginName}/${splat}`;
      const matched = table.match(pluginName, request.method, pathname);

      // Auth runs after matching so a plugin's public routes can skip it.
      // Unmatched requests keep the legacy behaviour of 401 before 404.
      const grants = permissionsProvider?.(pluginName);
      const authMode =
        matched && routeAuthMode(matched.route) !== 'required' && grants &&
        (grants.includes('routes.public') || grants.includes('*'))
          ? routeAuthMode(matched.route)
          : 'required';

      if (!matched) {
        if (authenticate) {
          const authResult = await authenticate(request, reply);
          if (authResult === reply || reply.sent) return reply;
        }
        return reply.status(404).send({ success: false, error: 'Plugin route not found' });
      }

      if (authMode === 'required') {
        if (authenticate) {
          const authResult = await authenticate(request, reply);
          if (authResult === reply || reply.sent) return reply;
        }
      } else if (authMode === 'optional' && resolveUser) {
        const user = await resolveUser(request);
        if (user) {
          (request as any).user = user;
        }
      }

      // B3-9: host-enforced per-caller authorization. If the matched route
      // declares a non-empty requiredPermissions list AND the route is not
      // public, the caller must hold at least one of them. Evaluation is
      // principal-first (design §5.7): panel tokens answer via canPanel,
      // server tokens via canServer on the route's :serverId target (or the
      // one-release target-less compat check when the route has none), node
      // tokens via canNode on :nodeId, and every answer intersects the
      // API-key ceiling inside the shared checks. Requests without an
      // attached principal keep the legacy flat-array hasGrant semantics for
      // one release. Routes declaring nothing keep today's behaviour
      // (backward compatible).
      const routeConfig = matched.route.config as {
        requiredPermissions?: string[];
        requiredPermissionFamilies?: Record<string, 'panel' | 'node' | 'server'>;
      } | undefined;
      const requiredPermissions = routeConfig?.requiredPermissions;
      if (authMode !== 'public' && Array.isArray(requiredPermissions) && requiredPermissions.length > 0) {
        const principal = requestRbacPrincipal(request);
        const userPerms: string[] = (request as any).user?.permissions ?? [];
        const families = routeConfig?.requiredPermissionFamilies ?? {};
        const answers = await Promise.all(requiredPermissions.map(async (permission) => {
          if (principal === null) return hasGrant(userPerms, permission);
          if (permission === 'admin.write' || permission === 'admin.read') {
            // Retired admin bits keep their expanded-set meaning one release.
            return flatPrincipalPermission(principal, permission);
          }
          const family = families[permission] ?? permissionFamily(permission) ?? 'panel';
          if (family === 'server') {
            const serverId = matched.params.serverId;
            if (serverId !== undefined) {
              let target: ServerTarget | null = null;
              try {
                target = await getServerTarget(serverId);
              } catch {
                target = null;
              }
              return target !== null && canServer(principal, permission, target);
            }
            // One-release target-less compat for server tokens on routes
            // without :serverId (registration logs the deprecation warning).
            return canNodeServersOnTarget(principal, permission, null);
          }
          if (family === 'node') {
            const nodeId = matched.params.nodeId;
            // A route without a node target must not inherit a grant on an
            // unrelated node; null requires the all-node grant explicitly.
            return canNodeOnTarget(principal, permission, nodeId ?? null);
          }
          return flatPrincipalPermission(principal, permission);
        }));
        if (!answers.some(Boolean)) {
          return reply.status(403).send({
            success: false,
            code: 'PLUGIN_ROUTE_FORBIDDEN',
            error: 'Permission denied',
          });
        }
      }

      Object.assign(request.params as object, matched.params);

      const okOnRequest = await runHooks(
        hookList((matched.route as RouteOptions).onRequest),
        authenticate,
        request,
        reply,
      );
      if (!okOnRequest) return;

      const okPre = await runHooks(
        hookList((matched.route as RouteOptions).preHandler),
        authenticate,
        request,
        reply,
      );
      if (!okPre) return;

      return (matched.route.handler as Function)(request, reply);
    },
  });
}
