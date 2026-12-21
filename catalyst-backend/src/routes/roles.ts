import { prisma } from '../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createAuditLog } from '../middleware/audit.js';
import { syncUserAdminRoleColumn } from '../auth.js';
import { hasGrant, getUserPermissions, PERMISSION_PRESETS, invalidateAdminUserCache, invalidateNodeAccessCache } from '../lib/permissions.js';
import { hasPermission, invalidateUserPermissions, PERMISSION_CATEGORIES } from '../lib/permissions-catalog.js';
import { apiError } from '../lib/http-error.js';
import { ErrorCodes } from '../shared-types.js';
import {
  buildPluginPermissionCategory,
  type PluginPermissionSource,
} from '../plugins/custom-permissions.js';
import { serialize } from '../utils/serialize.js';
import {
  assertCanChangeUserAccess,
  assertCanEditRole,
  assertGrantChangesCovered,
  assertInvariantHoldersRemain,
  assertSuperuser,
  invariantHolderCounts,
  isProtectedRole,
  RbacGuardError,
  rbacGrantsOnly,
} from '../lib/rbac/guards.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { getGrantsRoleNodeAssignments, getGrantsUserNodeAssignments } from '../lib/rbac/node-assignment-adapter.js';
import { legacyNodeFamilyPermissions, stripNodeFamilyLegacyPermissions } from '../lib/rbac/node-pairing.js';
import { narrowAssignmentsForHolders } from '../lib/rbac/assignment-narrowing.js';
import {
  applyLegacyPermissionTranslation,
  applyPreparedScopeTranslation,
  expandLegacyRolePermissions,
  fatalLegacyIssues,
  flattenGrantsForLegacy,
  mergeNormalizedGrants,
  normalizeGrantInputsToRows,
  runSerializableGrantRetry,
  translatePreparedRoleScope,
  writeRoleGrantDiff,
} from '../lib/rbac/role-grants.js';
import type { NormalizedGrant } from '../lib/rbac/types.js';
import { revokeSftpForRoleMembers, revokeSftpForUser, flushAllPermissionCaches, emitPermissionsUpdated, emitRoleMembersPermissionsUpdated, resolveGuardPrincipal, respondRbacGuard, legacyRoleGrantFootprint, legacyRoleFootprint, loadLegacyRoleForGuard, buildGrantCoverageContext, footprintHasProtectedPanelAccess, roleCoverageFootprint, roleGrantsForMode, withLegacyNodeFamilyCoverage, type RoleScopePayload, type PreparedRoleScope, prepareRoleScope, writePreparedRoleScope } from './roles-shared.js';

/**
 * @param options.pluginLoader Live plugin registry. Supplied so the permission
 *   catalog can also offer the permissions installed plugins expose — a
 *   plugin's own UI is gated on them, and nothing else lists them. Optional:
 *   Fastify passes its own register options here when the plugin is registered
 *   as `app.register(roleRoutes, { prefix })`.
 */
export async function roleRoutes(
  app: FastifyInstance,
  options?: { pluginLoader?: PluginPermissionSource },
) {
  const pluginLoader = options?.pluginLoader;
  const authenticate = (app as any).authenticate;

  // Request-based permission gate (Phase 3 key-scope swap): reads
  // request.user.permissions — the API key's own scope for key auth, the
  // role-resolved set for sessions — instead of re-resolving the owner's
  // DB permissions. Escalation guards below resolve the live request
  // principal (user ∧ API-key ceiling) via resolveGuardPrincipal.
  const checkPermission = (
    request: FastifyRequest,
    permission: string,
    reply: FastifyReply
  ): boolean => {
    if (!hasPermission(request, permission)) {
      apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions');
      return false;
    }
    return true;
  };

  // Grants mode rejects malformed/scoped/retired values with 400
  // VALIDATION_ERROR via apiError-shaped problem responses, matching the new
  // role editor and prepareRoleScope adapters. Preserved unknown panel tokens
  // (plugin tokens) are non-fatal so a GET -> PUT round-trip keeps them.
  const throwLegacyPermissionIssues = (
    issues: Parameters<typeof fatalLegacyIssues>[0],
  ): void => {
    const fatal = fatalLegacyIssues(issues);
    if (fatal.length === 0) return;
    throw new RbacGuardError(
      `Invalid role permissions: ${fatal.map((issue) => issue.message).join('; ')}`,
      400,
      ErrorCodes.VALIDATION_ERROR,
      fatal,
    );
  };

  // GET /api/roles - List all roles
  app.get(
    '/',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPermission(request, 'role.read', reply)) return reply;

      const grantsMode = await rbacGrantsOnly(prisma);
      const roles = await prisma.role.findMany({
        // Personal Direct-access roles never appear in role lists.
        where: { personalForUserId: null },
        orderBy: { name: 'asc' },
        include: {
          _count: {
            select: { users: true, serverGrants: true, nodeGrants: true },
          },
        },
      });

      // Grants mode counts unexpired server/node_servers scope grants from the
      // authoritative RoleGrant rows (not the legacy scope tables).
      const scopeCounts = new Map<string, { server: number; node: number }>();
      if (grantsMode && roles.length > 0) {
        const now = new Date();
        const grantRows = await prisma.roleGrant.findMany({
          where: {
            roleId: { in: roles.map((role) => role.id) },
            scope: { in: ['server', 'node_servers'] },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
          select: { roleId: true, scope: true },
        });
        for (const grant of grantRows) {
          const entry = scopeCounts.get(grant.roleId) ?? { server: 0, node: 0 };
          if (grant.scope === 'server') entry.server += 1;
          else entry.node += 1;
          scopeCounts.set(grant.roleId, entry);
        }
      }

      return reply.send({
        success: true,
        data: roles.map((role) => {
          const counts = scopeCounts.get(role.id);
          return {
            id: role.id,
            name: role.name,
            description: role.description,
            permissions: role.permissions,
            userCount: role._count.users,
            serverGrantCount: grantsMode ? (counts?.server ?? 0) : role._count.serverGrants,
            nodeGrantCount: grantsMode ? (counts?.node ?? 0) : role._count.nodeGrants,
            createdAt: role.createdAt,
            updatedAt: role.updatedAt,
          };
        }),
      });
    }
  );

  // GET /api/roles/:roleId - Get role details
  app.get(
    '/:roleId',
    { onRequest: [authenticate], schema: { summary: 'Get role details', description: 'Get role details with optional relation pagination.', tags: ['Roles'], params: { type: 'object', required: ['roleId'], properties: { roleId: { type: 'string' } } }, querystring: { type: 'object', properties: { relationPage: { type: 'integer', minimum: 1, maximum: 100000 }, relationLimit: { type: 'integer', minimum: 1, maximum: 100 } } }, response: { 200: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPermission(request, 'role.read', reply)) return reply;

      const { roleId } = request.params as { roleId: string };
      const query = request.query as { relationPage?: number; relationLimit?: number };
      const paginatedRelations = query.relationPage !== undefined || query.relationLimit !== undefined;
      const relationPage = Math.max(1, Math.floor(Number(query.relationPage ?? 1)) || 1);
      const relationLimit = Math.min(100, Math.max(1, Math.floor(Number(query.relationLimit ?? 50)) || 50));

      const role = await prisma.role.findUnique({
        where: { id: roleId },
        include: {
          _count: {
            select: { users: true, serverGrants: true, nodeGrants: true },
          },
          users: {
            select: {
              id: true,
              email: true,
              username: true,
            },
            orderBy: { username: 'asc' },
            ...(paginatedRelations ? { skip: (relationPage - 1) * relationLimit, take: relationLimit } : {}),
          },
          serverGrants: {
            select: {
              serverId: true,
              permissions: true,
              server: { select: { name: true, node: { select: { name: true } } } },
            },
            ...(paginatedRelations ? { skip: (relationPage - 1) * relationLimit, take: relationLimit } : {}),
          },
          nodeGrants: {
            select: {
              nodeId: true,
              permissions: true,
              node: { select: { name: true } },
            },
            ...(paginatedRelations ? { skip: (relationPage - 1) * relationLimit, take: relationLimit } : {}),
          },
        },
      });

      if (!role || role.personalForUserId !== null) {
        // Personal Direct-access roles are invisible to the legacy role API.
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      // Keep the wizard's scope complete even when the display relations are
      // explicitly paginated. These lean queries avoid loading related server
      // and node objects while preserving the existing scope contract.
      const grantsMode = await rbacGrantsOnly(prisma);
      let derivedPermissions: string[] | null = null;
      let scopeServerGrants: Array<{ serverId: string; permissions: string[] }>;
      let scopeNodeGrants: Array<{ nodeId: string | null; permissions: string[] }>;
      let displayServerGrants: unknown;
      let displayNodeGrants: unknown;
      let serverGrantTotal = role._count.serverGrants;
      let nodeGrantTotal = role._count.nodeGrants;
      if (grantsMode) {
        // Grants mode: derive the legacy scope shape from unexpired RoleGrant
        // rows; expired scope grants grant nothing and are excluded from
        // scope/serverGrants/nodeGrants/counts.
        const now = new Date();
        const grantRows = await prisma.roleGrant.findMany({
          where: {
            roleId,
            scope: { in: ['server', 'node_servers'] },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
          select: {
            scope: true,
            nodeId: true,
            serverId: true,
            permissions: true,
            server: { select: { name: true, node: { select: { name: true } } } },
            node: { select: { name: true } },
          },
          orderBy: { createdAt: 'asc' },
        });
        const serverRows = grantRows.flatMap((grant) =>
          grant.scope === 'server' && grant.serverId !== null
            ? [{
                serverId: grant.serverId,
                permissions: grant.permissions,
                server: grant.server,
              }]
            : [],
        );
        const nodeRows = grantRows.flatMap((grant) =>
          grant.scope === 'node_servers'
            ? [{
                nodeId: grant.nodeId,
                permissions: grant.permissions,
                node: grant.node,
              }]
            : [],
        );
        scopeServerGrants = serverRows;
        scopeNodeGrants = nodeRows;
        displayServerGrants = paginatedRelations
          ? serverRows.slice((relationPage - 1) * relationLimit, relationPage * relationLimit)
          : serverRows;
        displayNodeGrants = paginatedRelations
          ? nodeRows.slice((relationPage - 1) * relationLimit, relationPage * relationLimit)
          : nodeRows;
        serverGrantTotal = serverRows.length;
        nodeGrantTotal = nodeRows.length;

        // Spec §6.1: in grants mode the response carries permissions derived
        // from the role's grants, not the raw (possibly stale) column. The
        // projection matches the legacy column format the new editor writes:
        // the /auth/me flatten of the grants with node-family values stripped.
        const allGrantRows = await prisma.roleGrant.findMany({
          where: { roleId },
          select: {
            scope: true,
            nodeId: true,
            serverId: true,
            permissions: true,
            expiresAt: true,
          },
        });
        derivedPermissions = stripNodeFamilyLegacyPermissions(
          flattenGrantsForLegacy(normalizeGrantInputsToRows(allGrantRows)),
        );
      } else {
        const scopeRelations: [
          Array<{ serverId: string; permissions: string[] }>,
          Array<{ nodeId: string | null; permissions: string[] }>,
        ] = paginatedRelations
          ? await Promise.all([
              prisma.roleServerGrant.findMany({ where: { roleId }, select: { serverId: true, permissions: true } }),
              prisma.roleNodeGrant.findMany({ where: { roleId }, select: { nodeId: true, permissions: true } }),
            ])
          : [role.serverGrants, role.nodeGrants];
        [scopeServerGrants, scopeNodeGrants] = scopeRelations;
        displayServerGrants = role.serverGrants;
        displayNodeGrants = role.nodeGrants;
      }

      // Derive the wizard scope shape from the stored grants (single mode).
      const scopePermissions = [
        ...new Set(
          [...scopeServerGrants, ...scopeNodeGrants].flatMap((g) => g.permissions)
        ),
      ];
      const scope =
        scopeServerGrants.length > 0
          ? {
              mode: 'servers' as const,
              serverIds: scopeServerGrants.map((g) => g.serverId),
              permissions: scopePermissions,
            }
          : scopeNodeGrants.length > 0
            ? {
                mode: 'nodes' as const,
                nodeIds: scopeNodeGrants.map((g) => g.nodeId ?? '*'),
                permissions: scopePermissions,
              }
            : { mode: 'none' as const, permissions: [] };

      return reply.send(serialize({
        success: true,
        data: {
          id: role.id,
          name: role.name,
          description: role.description,
          permissions: derivedPermissions ?? role.permissions,
          userCount: role._count.users,
          users: role.users,
          scope,
          serverGrants: displayServerGrants,
          nodeGrants: displayNodeGrants,
          ...(paginatedRelations
            ? {
                relationPagination: {
                  page: relationPage,
                  limit: relationLimit,
                  users: { total: role._count.users, totalPages: Math.ceil(role._count.users / relationLimit) },
                  serverGrants: { total: serverGrantTotal, totalPages: Math.ceil(serverGrantTotal / relationLimit) },
                  nodeGrants: { total: nodeGrantTotal, totalPages: Math.ceil(nodeGrantTotal / relationLimit) },
                },
              }
            : {}),
          createdAt: role.createdAt,
          updatedAt: role.updatedAt,
        },
      }));
    }
  );

  // POST /api/roles - Create role
  app.post(
    '/',
    { onRequest: [authenticate], schema: { summary: 'Create a role', description: 'Create a role with permissions and optional scope.', tags: ['Roles'], response: { 201: { type: 'object', additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;

      if (!checkPermission(request, 'role.create', reply)) return reply;

      const { name, description, permissions } = request.body as {
        name: string;
        description?: string;
        permissions: string[];
      };

      if (!name || name.trim().length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Role name is required');
      }

      if (!Array.isArray(permissions)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Permissions must be an array');
      }

      // Resolve the editor's live principal (user ∧ API-key ceiling) for the
      // target-aware scope validator and the authoritative diff guard below.
      const editor = await resolveGuardPrincipal(request);

      // Scoped access (role wizard step 3) — optional on create.
      const scope = (request.body as { scope?: RoleScopePayload }).scope;

      // Role-diff guard and write share one Serializable snapshot: every retry
      // re-reads the role/grants and recomputes coverage and holder counts.
      const grantsMode = await rbacGrantsOnly(prisma);

      const createRole = async (tx: PrismaClient, client: PrismaClient) => {
        const existing = await tx.role.findFirst({
          where: { name: { equals: name.trim(), mode: 'insensitive' } },
          select: { id: true },
        });

        if (existing !== null) {
          throw new RbacGuardError('Role with this name already exists', 409, ErrorCodes.ROLE_NAME_TAKEN);
        }

        // Scoped access (role wizard step 3) — optional on create. Validate it
        // before creating the role so a rejected scope never leaves a row behind.
        let preparedScope: PreparedRoleScope | null = null;
        if (scope) {
          try {
            preparedScope = await prepareRoleScope(scope, editor, client);
          } catch (err) {
            const e = err as { statusCode?: number; message?: string };
            if (e?.statusCode) {
              const code = e.statusCode === 403 ? ErrorCodes.PERMISSION_DENIED : ErrorCodes.VALIDATION_ERROR;
              throw new RbacGuardError(e.message as string, e.statusCode as 400 | 403, code);
            }
            throw err;
          }
        }

        let translatedGrants: NormalizedGrant[] | null = null;
        let nodeFamilyPermissions: string[] = [];
        if (grantsMode) {
          const expanded = await expandLegacyRolePermissions(client, permissions, {
            keepUnknownInPanel: true,
          });
          throwLegacyPermissionIssues(expanded.issues);
          const scopeGrants = preparedScope ? translatePreparedRoleScope(preparedScope) : [];
          translatedGrants = mergeNormalizedGrants([...expanded.grants, ...scopeGrants]);
          nodeFamilyPermissions = expanded.nodePermissions;
        }
        // The editor must cover every grant the new role would hold (target-aware,
        // intersecting the API-key ceiling); protected-class panel access is
        // superuser-only. Runs before any write.
        const after = translatedGrants ?? legacyRoleGrantFootprint({
          permissions,
          nodeGrants: preparedScope?.nodeGrants ?? [],
          serverGrants: preparedScope?.serverGrants ?? [],
        });
        // Unscoped node-family values take effect through assignment pairing
        // (§7.1 step 8), never as grants; feed them to the coverage diff as a
        // null-target node grant so a grants-mode write is at least as strict
        // as legacy mode (which sees them via legacyRoleGrantFootprint).
        const coverageAfter = grantsMode
          ? withLegacyNodeFamilyCoverage(after, nodeFamilyPermissions)
          : after;
        if (footprintHasProtectedPanelAccess(after)) assertSuperuser(editor);
        assertGrantChangesCovered(
          editor,
          [],
          coverageAfter,
          await buildGrantCoverageContext(coverageAfter, client),
        );
        const beforeHolders = grantsMode ? await invariantHolderCounts(client) : null;

        const created = await tx.role.create({
          data: {
            name: name.trim(),
            description: description?.trim() || null,
            permissions,
          },
        });
        if (grantsMode) {
          if (translatedGrants && translatedGrants.length > 0) {
            await tx.roleGrant.createMany({
              data: translatedGrants.map((grant) => ({
                roleId: created.id,
                scope: grant.scope,
                nodeId: grant.nodeId,
                serverId: grant.serverId,
                permissions: [...grant.permissions],
                expiresAt: grant.expiresAt,
              })),
            });
          }
          await narrowAssignmentsForHolders(client, { roleIds: [created.id] });
          if (beforeHolders) {
            await assertInvariantHoldersRemain(client, beforeHolders);
          }
        } else if (preparedScope) {
          await writePreparedRoleScope(tx, created.id, preparedScope);
        }
        return created;
      };

      let role: Awaited<ReturnType<typeof prisma.role.create>>;
      try {
        role = grantsMode
          ? await runSerializableGrantRetry(prisma, async (tx) =>
              createRole(tx, tx as unknown as PrismaClient),
            )
          : await prisma.$transaction(
              async (tx) =>
                createRole(tx as unknown as PrismaClient, tx as unknown as PrismaClient),
              { maxWait: 10_000, timeout: 60_000 },
            );
      } catch (err) {
        if (respondRbacGuard(reply, err)) return reply;
        throw err;
      }

      await createAuditLog(userId, {
        request,
        action: 'role.create',
        resource: 'role',
        resourceId: role.id,
        details: {
          name: role.name,
          permissions,
          scope: scope ? { mode: scope.mode } : undefined,
        },
      });

      // Scoped grants change what members can do — flush caches
      if (scope || grantsMode) {
        flushAllPermissionCaches();
      }

      reply.status(201).send(serialize({
        success: true,
        data: role,
      }));

      // Broadcast role_created event
      const wsGatewayRoleCreated = (app as any).wsGateway;
      if (wsGatewayRoleCreated?.pushToAdminSubscribers) {
        wsGatewayRoleCreated.pushToAdminSubscribers('role_created', {
          type: 'role_created',
          roleId: role.id,
          roleName: role.name,
          createdBy: userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );
  app.put(
    '/:roleId',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;

      if (!checkPermission(request, 'role.update', reply)) return reply;

      const { roleId } = request.params as { roleId: string };
      const { name, description, permissions, scope } = request.body as {
        name?: string;
        description?: string;
        permissions?: string[];
        scope?: RoleScopePayload;
      };

      // Load the role for guard evaluation; personal Direct-access roles are
      // rejected here (null → 404) on every legacy role path. This pre-check
      // preserves the authorization-before-grants-mode error order; the
      // transaction callback re-reads the role and re-evaluates every guard on
      // the transaction snapshot.
      const role = await loadLegacyRoleForGuard(roleId);

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      const editor = await resolveGuardPrincipal(request);

      // Protected-role guard: editing a protected role (administratorLevel,
      // protected-class panel grants, or a protected member) is superuser-only;
      // otherwise role.update is required. Evaluated on the live principal.
      try {
        await assertCanEditRole(prisma, editor, role, { allowSelf: true });
      } catch (err) {
        if (respondRbacGuard(reply, err)) return reply;
        throw err;
      }

      const grantsMode = await rbacGrantsOnly(prisma);

      const applyUpdate = async (tx: PrismaClient, client: PrismaClient) => {
        const freshRole = await loadLegacyRoleForGuard(roleId, tx);
        if (!freshRole) {
          throw new RbacGuardError('Role not found', 404, ErrorCodes.ROLE_NOT_FOUND);
        }
        await assertCanEditRole(client, editor, freshRole, { allowSelf: true });

        // Prevent self-modification: users cannot update a role they are assigned to
        if (freshRole.users.some((member) => member.id === userId)) {
          throw new RbacGuardError(
            'Cannot modify a role you are assigned to',
            403,
            ErrorCodes.ADMIN_SELF_MODIFICATION,
          );
        }

        // Check for duplicate name
        if (name && name.trim() !== freshRole.name) {
          const existing = await tx.role.findFirst({
            where: {
              name: { equals: name.trim(), mode: 'insensitive' },
              id: { not: roleId },
            },
            select: { id: true },
          });
          if (existing !== null) {
            throw new RbacGuardError(
              'Role with this name already exists',
              409,
              ErrorCodes.ROLE_NAME_TAKEN,
            );
          }
        }

        const updateData: any = {};
        if (name !== undefined) updateData.name = name.trim();
        if (description !== undefined) updateData.description = description?.trim() || null;
        if (permissions !== undefined) {
          if (!Array.isArray(permissions)) {
            throw new RbacGuardError('Permissions must be an array', 400, ErrorCodes.VALIDATION_ERROR);
          }
          updateData.permissions = permissions;
        }

        // Validate the scoped-access payload BEFORE any write. A rejected scope
        // must leave both the role row and its existing grants untouched.
        let preparedScope: PreparedRoleScope | null = null;
        if (scope !== undefined) {
          try {
            preparedScope = await prepareRoleScope(scope, editor, client);
          } catch (err) {
            const e = err as { statusCode?: number; message?: string };
            if (e?.statusCode) {
              const code = e.statusCode === 403 ? ErrorCodes.PERMISSION_DENIED : ErrorCodes.VALIDATION_ERROR;
              throw new RbacGuardError(e.message as string, e.statusCode as 400 | 403, code);
            }
            throw err;
          }
        }

        // Role-diff guard: when grants change, every added/removed permission
        // and expiry change requires editor coverage on the same target (live
        // principal ∧ API-key ceiling). Protected-class panel access is
        // superuser-only. Name/description-only edits skip the diff and
        // last-holder scans (assertCanEditRole still gates protected roles).
        const grantsChanged = permissions !== undefined || preparedScope !== null;
        let beforeHolders: Awaited<ReturnType<typeof invariantHolderCounts>> | null = null;
        let grantsBefore: NormalizedGrant[] | null = null;
        let grantsAfter: NormalizedGrant[] | null = null;
        if (grantsChanged) {
          if (grantsMode) {
            grantsBefore = roleGrantsForMode(freshRole);
            let nextGrants = grantsBefore;
            let nodeFamilyBefore: string[] = [];
            let nodeFamilyAfter: string[] = [];
            const oldColumnExpanded = await expandLegacyRolePermissions(client, freshRole.permissions, {
              keepUnknownInPanel: true,
            });
            // Scope replacement runs first, then the permissions delta, so a
            // permission-derived unscoped server grant is not dropped by the
            // scope save (matches POST with both permissions and scope).
            if (preparedScope !== null) {
              nextGrants = applyPreparedScopeTranslation(
                nextGrants,
                translatePreparedRoleScope(preparedScope, { current: nextGrants }),
              );
              nodeFamilyBefore = oldColumnExpanded.nodePermissions;
              nodeFamilyAfter = oldColumnExpanded.nodePermissions;
            }
            if (permissions !== undefined) {
              const afterExpanded = await expandLegacyRolePermissions(client, permissions, {
                keepUnknownInPanel: true,
              });
              throwLegacyPermissionIssues(afterExpanded.issues);
              nextGrants = applyLegacyPermissionTranslation(
                nextGrants,
                oldColumnExpanded.grants,
                afterExpanded.grants,
              );
              nodeFamilyBefore = oldColumnExpanded.nodePermissions;
              nodeFamilyAfter = afterExpanded.nodePermissions;
            }
            grantsAfter = mergeNormalizedGrants(nextGrants);
            // Node-family column values pair through assignments (§7.1 step 8);
            // include them in the coverage diff as null-target node grants.
            const coverageBefore = withLegacyNodeFamilyCoverage(grantsBefore, nodeFamilyBefore);
            const coverageAfter = withLegacyNodeFamilyCoverage(grantsAfter, nodeFamilyAfter);
            if (footprintHasProtectedPanelAccess(grantsAfter)) assertSuperuser(editor);
            assertGrantChangesCovered(
              editor,
              coverageBefore,
              coverageAfter,
              await buildGrantCoverageContext([...coverageBefore, ...coverageAfter], client),
            );
            beforeHolders = await invariantHolderCounts(client);
            // Keep Role.permissions derived from the final grants (node-family
            // stripped) plus the legacy route's node-family values retained for
            // pairing on a scope save, matching the new editor's derived column.
            // A permissions-only PUT keeps the legacy array the route wrote.
            if (preparedScope !== null) {
              const retainedNodeFamily = legacyNodeFamilyPermissions(
                permissions !== undefined ? permissions : freshRole.permissions,
              );
              updateData.permissions = [...new Set([
                ...retainedNodeFamily,
                ...stripNodeFamilyLegacyPermissions(flattenGrantsForLegacy(grantsAfter)),
              ])];
            }
          } else {
            const before = legacyRoleFootprint(freshRole);
            const after = legacyRoleGrantFootprint({
              permissions: permissions !== undefined ? permissions : freshRole.permissions,
              nodeGrants: preparedScope ? preparedScope.nodeGrants : freshRole.nodeGrants,
              serverGrants: preparedScope ? preparedScope.serverGrants : freshRole.serverGrants,
            });
            if (footprintHasProtectedPanelAccess(after)) assertSuperuser(editor);
            assertGrantChangesCovered(
              editor,
              before,
              after,
              await buildGrantCoverageContext([...before, ...after], client),
            );
            beforeHolders = await invariantHolderCounts(client);
          }
        }

        const next = await tx.role.update({
          where: { id: roleId },
          data: updateData,
        });
        if (grantsMode) {
          if (grantsBefore !== null && grantsAfter !== null) {
            await writeRoleGrantDiff(tx, roleId, grantsBefore, grantsAfter);
          }
          if (grantsChanged) {
            await narrowAssignmentsForHolders(client, {
              userIds: freshRole.users.map((user) => user.id),
              roleIds: [roleId],
            });
          }
        } else if (preparedScope) {
          await writePreparedRoleScope(tx, roleId, preparedScope);
        }
        // Last-holder invariant runs in the same transaction so a violation
        // rolls the write back.
        if (beforeHolders) {
          await assertInvariantHoldersRemain(client, beforeHolders);
        }
        return { updated: next, oldName: freshRole.name, updateData, preparedScope };
      };

      let updateResult: Awaited<ReturnType<typeof applyUpdate>>;
      try {
        updateResult = grantsMode
          ? await runSerializableGrantRetry(prisma, async (tx) =>
              applyUpdate(tx, tx as unknown as PrismaClient),
            )
          : await prisma.$transaction(
              async (tx) =>
                applyUpdate(tx as unknown as PrismaClient, tx as unknown as PrismaClient),
              { maxWait: 10_000, timeout: 60_000, isolationLevel: 'Serializable' },
            );
      } catch (err) {
        if (respondRbacGuard(reply, err)) return reply;
        throw err;
      }
      const { updated, oldName, updateData, preparedScope } = updateResult;

      // Scoped access replace-all (role wizard step 3)
      const scopeChanged = preparedScope !== null;

      // Role permission changes affect all assigned users — flush cache
      if (permissions !== undefined || scopeChanged) {
        flushAllPermissionCaches();
        void emitRoleMembersPermissionsUpdated(app, roleId);
        await revokeSftpForRoleMembers(roleId);
      }

      await createAuditLog(userId, {
        request,
        action: 'role.update',
        resource: 'role',
        resourceId: roleId,
        details: {
          name: oldName,
          changes: updateData,
          scope: scopeChanged && scope ? { mode: scope.mode } : undefined,
        },
      });

      reply.send(serialize({
        success: true,
        data: updated,
      }));

      // Broadcast role_updated event
      const wsGatewayRoleUpdated = (app as any).wsGateway;
      if (wsGatewayRoleUpdated?.pushToAdminSubscribers) {
        wsGatewayRoleUpdated.pushToAdminSubscribers('role_updated', {
          type: 'role_updated',
          roleId: updated.id,
          roleName: updated.name,
          updatedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );
  app.delete(
    '/:roleId',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;

      if (!checkPermission(request, 'role.delete', reply)) return reply;

      const { roleId } = request.params as { roleId: string };

      // Personal Direct-access roles are rejected here (null → 404).
      const role = await loadLegacyRoleForGuard(roleId);

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      // Role deletion refuses while members remain (status-quo rule).
      if (role.users.length > 0) {
        return apiError(reply, 409, ErrorCodes.ROLE_IN_USE, 'Cannot delete role with assigned users', {
          params: { userCount: role.users.length },
        });
      }

      const editor = await resolveGuardPrincipal(request);

      // F27: capture members before the delete (the guard above rejects
      // assigned roles, so normally none; this stays correct under races).
      const memberIds = role.users.map((member) => member.id);

      try {
        // Protected-role check, holder counts and the delete share one
        // Serializable snapshot so a retry re-evaluates from fresh reads.
        await runSerializableGrantRetry(prisma, async (tx) => {
          const client = tx as unknown as PrismaClient;
          const freshRole = await loadLegacyRoleForGuard(roleId, client);
          if (freshRole === null) {
            throw new RbacGuardError('Role not found', 404, ErrorCodes.ROLE_NOT_FOUND);
          }
          if (freshRole.users.length > 0) {
            throw new RbacGuardError('Cannot delete role with assigned users', 409, ErrorCodes.ROLE_IN_USE, undefined, {
              params: { userCount: freshRole.users.length },
            });
          }
          // Deleting a protected role is a protected-role edit: superuser-only.
          if (await isProtectedRole(client, freshRole)) assertSuperuser(editor);
          const beforeHolders = await invariantHolderCounts(client);
          await client.role.delete({ where: { id: roleId } });
          await assertInvariantHoldersRemain(client, beforeHolders);
        });
      } catch (err) {
        if (respondRbacGuard(reply, err)) return reply;
        throw err;
      }

      // Grants cascade with the role; members may lose scoped access
      flushAllPermissionCaches();
      for (const memberId of memberIds) {
        emitPermissionsUpdated(app, memberId);
        await revokeSftpForUser(memberId);
      }

      await createAuditLog(userId, {
        request,
        action: 'role.delete',
        resource: 'role',
        resourceId: roleId,
        details: { name: role.name },
      });

      reply.send({ success: true });

      // Broadcast role_deleted event
      const wsGatewayRoleDeleted = (app as any).wsGateway;
      if (wsGatewayRoleDeleted?.pushToAdminSubscribers) {
        wsGatewayRoleDeleted.pushToAdminSubscribers('role_deleted', {
          type: 'role_deleted',
          roleId,
          roleName: role.name,
          deletedBy: userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );
  app.post(
    '/:roleId/permissions',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;

      if (!checkPermission(request, 'role.update', reply)) return reply;

      const { roleId } = request.params as { roleId: string };
      const { permission } = request.body as { permission: string };

      if (!permission || typeof permission !== 'string') {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Permission is required');
      }

      // Personal Direct-access roles are rejected here (null → 404). Pre-check
      // preserves error order; the write callback re-reads and re-evaluates on
      // the transaction snapshot so a retry never reuses stale grants.
      const role = await loadLegacyRoleForGuard(roleId);

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      const editor = await resolveGuardPrincipal(request);

      // Protected-role guard: adding permissions to a protected role is
      // superuser-only; otherwise role.update is required.
      try {
        await assertCanEditRole(prisma, editor, role, { allowSelf: true });
      } catch (err) {
        if (respondRbacGuard(reply, err)) return reply;
        throw err;
      }

      const grantsMode = await rbacGrantsOnly(prisma);

      const addPermission = async (tx: PrismaClient, client: PrismaClient) => {
        const freshRole = await loadLegacyRoleForGuard(roleId, tx);
        if (!freshRole) {
          throw new RbacGuardError('Role not found', 404, ErrorCodes.ROLE_NOT_FOUND);
        }
        await assertCanEditRole(client, editor, freshRole, { allowSelf: true });

        // Prevent self-modification: users cannot add permissions to a role they are assigned to
        if (freshRole.users.some((member) => member.id === userId)) {
          throw new RbacGuardError(
            'Cannot modify a role you are assigned to',
            403,
            ErrorCodes.ADMIN_SELF_MODIFICATION,
          );
        }

        if (freshRole.permissions.includes(permission)) {
          throw new RbacGuardError(
            'Role already has this permission',
            409,
            ErrorCodes.ROLE_PERMISSION_EXISTS,
          );
        }

        const newPermissions = [...freshRole.permissions, permission];
        let grantsBefore: NormalizedGrant[] | null = null;
        let grantsAfter: NormalizedGrant[] | null = null;
        let beforeHolders: Awaited<ReturnType<typeof invariantHolderCounts>> | null = null;

        // Role-diff guard: the editor must cover the added grant (target-aware,
        // intersecting the API-key ceiling); protected-class panel access is
        // superuser-only. Runs before the write.
        if (grantsMode) {
          grantsBefore = roleGrantsForMode(freshRole);
          const beforeExpanded = await expandLegacyRolePermissions(client, freshRole.permissions, {
            keepUnknownInPanel: true,
          });
          const afterExpanded = await expandLegacyRolePermissions(client, newPermissions, {
            keepUnknownInPanel: true,
          });
          throwLegacyPermissionIssues(afterExpanded.issues);
          grantsAfter = applyLegacyPermissionTranslation(
            grantsBefore,
            beforeExpanded.grants,
            afterExpanded.grants,
          );
          const coverageBefore = withLegacyNodeFamilyCoverage(grantsBefore, beforeExpanded.nodePermissions);
          const coverageAfter = withLegacyNodeFamilyCoverage(grantsAfter, afterExpanded.nodePermissions);
          if (footprintHasProtectedPanelAccess(grantsAfter)) assertSuperuser(editor);
          assertGrantChangesCovered(
            editor,
            coverageBefore,
            coverageAfter,
            await buildGrantCoverageContext([...coverageBefore, ...coverageAfter], client),
          );
          beforeHolders = await invariantHolderCounts(client);
        } else {
          const before = legacyRoleFootprint(freshRole);
          const after = legacyRoleGrantFootprint({
            permissions: newPermissions,
            nodeGrants: freshRole.nodeGrants,
            serverGrants: freshRole.serverGrants,
          });
          if (footprintHasProtectedPanelAccess(after)) assertSuperuser(editor);
          assertGrantChangesCovered(
            editor,
            before,
            after,
            await buildGrantCoverageContext([...before, ...after], client),
          );
        }

        const next = await tx.role.update({
          where: { id: roleId },
          data: {
            permissions: newPermissions,
          },
        });
        if (grantsMode && grantsBefore !== null && grantsAfter !== null) {
          await writeRoleGrantDiff(tx, roleId, grantsBefore, grantsAfter);
          await narrowAssignmentsForHolders(client, {
            userIds: freshRole.users.map((user) => user.id),
            roleIds: [roleId],
          });
        }
        if (beforeHolders) {
          await assertInvariantHoldersRemain(client, beforeHolders);
        }
        return { updated: next, roleName: freshRole.name };
      };

      let addResult: Awaited<ReturnType<typeof addPermission>>;
      try {
        addResult = grantsMode
          ? await runSerializableGrantRetry(prisma, async (tx) =>
              addPermission(tx, tx as unknown as PrismaClient),
            )
          : await addPermission(prisma, prisma);
      } catch (err) {
        if (respondRbacGuard(reply, err)) return reply;
        throw err;
      }
      const { updated, roleName } = addResult;

      // Permission set changed for all users with this role
      flushAllPermissionCaches();
      void emitRoleMembersPermissionsUpdated(app, roleId);
      await revokeSftpForRoleMembers(roleId);

      await createAuditLog(userId, {
        request,
        action: 'role.permission.add',
        resource: 'role',
        resourceId: roleId,
        details: { name: roleName, permission },
      });

      reply.send(serialize({
        success: true,
        data: updated,
      }));

      // Broadcast role_updated event (permission added)
      const wsGatewayPermAdded = (app as any).wsGateway;
      if (wsGatewayPermAdded?.pushToAdminSubscribers) {
        wsGatewayPermAdded.pushToAdminSubscribers('role_updated', {
          type: 'role_updated',
          roleId,
          roleName: updated.name,
          updatedBy: userId,
          change: 'permission_added',
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // DELETE /api/roles/:roleId/permissions/:permission - Remove permission from role
  // We need to encode the permission in the URL path
  app.delete(
    '/:roleId/permissions/*',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;

      if (!checkPermission(request, 'role.update', reply)) return reply;

      const { roleId } = request.params as { roleId: string };
      // Get the wildcard param which contains our permission
      const permission = (request.params as any)['*'];

      if (!permission) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Permission is required');
      }

      // Personal Direct-access roles are rejected here (null → 404). Pre-check
      // preserves error order; the write callback re-reads and re-evaluates on
      // the transaction snapshot so a retry never reuses stale grants.
      const role = await loadLegacyRoleForGuard(roleId);

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      const editor = await resolveGuardPrincipal(request);

      // Protected-role guard: removing a permission from a protected role is
      // superuser-only; otherwise role.update is required.
      try {
        await assertCanEditRole(prisma, editor, role, { allowSelf: true });
      } catch (err) {
        if (respondRbacGuard(reply, err)) return reply;
        throw err;
      }

      const grantsMode = await rbacGrantsOnly(prisma);

      const removePermission = async (tx: PrismaClient, client: PrismaClient) => {
        const freshRole = await loadLegacyRoleForGuard(roleId, tx);
        if (!freshRole) {
          throw new RbacGuardError('Role not found', 404, ErrorCodes.ROLE_NOT_FOUND);
        }
        await assertCanEditRole(client, editor, freshRole, { allowSelf: true });

        // Prevent self-modification: users cannot remove permissions from a role they are assigned to
        if (freshRole.users.some((member) => member.id === userId)) {
          throw new RbacGuardError(
            'Cannot modify a role you are assigned to',
            403,
            ErrorCodes.ADMIN_SELF_MODIFICATION,
          );
        }

        if (!freshRole.permissions.includes(permission)) {
          throw new RbacGuardError(
            'Role does not have this permission',
            404,
            ErrorCodes.ROLE_PERMISSION_NOT_FOUND,
          );
        }

        const newPermissions = freshRole.permissions.filter((p) => p !== permission);
        let beforeHolders: Awaited<ReturnType<typeof invariantHolderCounts>> | null = null;
        let grantsBefore: NormalizedGrant[] | null = null;
        let grantsAfter: NormalizedGrant[] | null = null;

        // Role-diff guard: removals and narrowing require editor coverage on the
        // same target (live principal ∧ API-key ceiling). The last-holder
        // invariant replaces the ad-hoc last-admin check and runs in the same
        // transaction as the write so a violation rolls it back.
        if (grantsMode) {
          grantsBefore = roleGrantsForMode(freshRole);
          const beforeExpanded = await expandLegacyRolePermissions(client, freshRole.permissions, {
            keepUnknownInPanel: true,
          });
          const afterExpanded = await expandLegacyRolePermissions(client, newPermissions, {
            keepUnknownInPanel: true,
          });
          throwLegacyPermissionIssues(afterExpanded.issues);
          grantsAfter = applyLegacyPermissionTranslation(
            grantsBefore,
            beforeExpanded.grants,
            afterExpanded.grants,
          );
          const coverageBefore = withLegacyNodeFamilyCoverage(grantsBefore, beforeExpanded.nodePermissions);
          const coverageAfter = withLegacyNodeFamilyCoverage(grantsAfter, afterExpanded.nodePermissions);
          assertGrantChangesCovered(
            editor,
            coverageBefore,
            coverageAfter,
            await buildGrantCoverageContext([...coverageBefore, ...coverageAfter], client),
          );
          beforeHolders = await invariantHolderCounts(client);
        } else {
          const before = legacyRoleFootprint(freshRole);
          const after = legacyRoleGrantFootprint({
            permissions: newPermissions,
            nodeGrants: freshRole.nodeGrants,
            serverGrants: freshRole.serverGrants,
          });
          assertGrantChangesCovered(
            editor,
            before,
            after,
            await buildGrantCoverageContext([...before, ...after], client),
          );
          beforeHolders = await invariantHolderCounts(client);
        }

        const next = await tx.role.update({
          where: { id: roleId },
          data: {
            permissions: newPermissions,
          },
        });
        if (grantsMode && grantsBefore !== null && grantsAfter !== null) {
          await writeRoleGrantDiff(tx, roleId, grantsBefore, grantsAfter);
          await narrowAssignmentsForHolders(client, {
            userIds: freshRole.users.map((user) => user.id),
            roleIds: [roleId],
          });
        }
        if (beforeHolders) {
          await assertInvariantHoldersRemain(client, beforeHolders);
        }
        return { updated: next, roleName: freshRole.name };
      };

      let removeResult: Awaited<ReturnType<typeof removePermission>>;
      try {
        removeResult = grantsMode
          ? await runSerializableGrantRetry(prisma, async (tx) =>
              removePermission(tx, tx as unknown as PrismaClient),
            )
          : await prisma.$transaction(
              async (tx) =>
                removePermission(tx as unknown as PrismaClient, tx as unknown as PrismaClient),
              { isolationLevel: 'Serializable' },
            );
      } catch (err) {
        if (respondRbacGuard(reply, err)) return reply;
        throw err;
      }
      const { updated, roleName } = removeResult;

      flushAllPermissionCaches();
      void emitRoleMembersPermissionsUpdated(app, roleId);
      await revokeSftpForRoleMembers(roleId);

      await createAuditLog(userId, {
        request,
        action: 'role.permission.remove',
        resource: 'role',
        resourceId: roleId,
        details: { name: roleName, permission },
      });

      reply.send(serialize({
        success: true,
        data: updated,
      }));

      // Broadcast role_updated event (permission removed)
      const wsGatewayPermRemoved = (app as any).wsGateway;
      if (wsGatewayPermRemoved?.pushToAdminSubscribers) {
        wsGatewayPermRemoved.pushToAdminSubscribers('role_updated', {
          type: 'role_updated',
          roleId,
          roleName: updated.name,
          updatedBy: userId,
          change: 'permission_removed',
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // POST /api/roles/:roleId/users/:userId - Assign role to user
  app.post(
    '/:roleId/users/:userId',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const currentUserId = request.user.userId;

      if (!checkPermission(request, 'user.set_roles', reply)) return reply;

      const { roleId, userId } = request.params as { roleId: string; userId: string };

      const [role, user] = await Promise.all([
        // Personal Direct-access roles cannot be assigned (null → 404).
        loadLegacyRoleForGuard(roleId),
        prisma.user.findUnique({ where: { id: userId } }),
      ]);

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      if (!user) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }

      // Prevent self-assignment: users cannot assign roles to themselves
      if (userId === currentUserId) {
        return apiError(reply, 403, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot assign roles to yourself');
      }

      const editor = await resolveGuardPrincipal(request);

      let roleName: string;
      try {
        // Role/user reads, coverage footprint and holder counts all run inside
        // the transaction callback so a Serializable retry recomputes from its
        // snapshot instead of reusing stale pre-transaction reads.
        const result = await runSerializableGrantRetry(prisma, async (tx) => {
          const client = tx as unknown as PrismaClient;
          const freshRole = await loadLegacyRoleForGuard(roleId, client);
          if (freshRole === null) {
            throw new RbacGuardError('Role not found', 404, ErrorCodes.ROLE_NOT_FOUND);
          }
          const freshUser = await client.user.findUnique({ where: { id: userId } });
          if (freshUser === null) {
            throw new RbacGuardError('User not found', 404, ErrorCodes.ADMIN_USER_NOT_FOUND);
          }
          // Protected-account guard: changing a protected user's roles is
          // superuser-only; otherwise user.set_roles is required.
          await assertCanChangeUserAccess(client, editor, userId);
          // Protected-role membership is superuser-only too.
          if (await isProtectedRole(client, freshRole)) assertSuperuser(editor);
          // Role-diff guard: the assigner must cover every grant the role holds
          // (grants-mode RoleGrant rows AND legacy stores in legacy mode),
          // target-aware and intersecting the API-key ceiling.
          const grants = await roleCoverageFootprint(freshRole, { client });
          assertGrantChangesCovered(editor, [], grants, await buildGrantCoverageContext(grants, client));

          const existingRole = await client.user.findFirst({
            where: { id: userId, roles: { some: { id: roleId } } },
          });
          if (existingRole) {
            throw new RbacGuardError('User already has this role', 409, ErrorCodes.ROLE_ALREADY_ASSIGNED);
          }

          const beforeHolders = await invariantHolderCounts(client);
          await client.user.update({
            where: { id: userId },
            data: { roles: { connect: { id: roleId } } },
          });
          await narrowAssignmentsForHolders(client, { userIds: [userId], roleIds: [roleId] });
          await assertInvariantHoldersRemain(client, beforeHolders);
          return { roleName: freshRole.name };
        });
        roleName = result.roleName;
      } catch (err) {
        if (respondRbacGuard(reply, err)) return reply;
        throw err;
      }

      invalidateUserPermissions(userId);
      invalidateAdminUserCache(userId);
      invalidateNodeAccessCache(userId);
      emitPermissionsUpdated(app, userId);
      await revokeSftpForUser(userId);
      // Keep the derived better-auth User.role column in sync (TARGET §2.10b).
      await syncUserAdminRoleColumn(userId);

      await createAuditLog(currentUserId, {
        request,
        action: 'user.role.assign',
        resource: 'user',
        resourceId: userId,
        details: { roleId, roleName },
      });

      reply.send({ success: true });

      // Broadcast user_updated event (role assigned)
      const wsGatewayRoleAssign = (app as any).wsGateway;
      if (wsGatewayRoleAssign?.pushToAdminSubscribers) {
        wsGatewayRoleAssign.pushToAdminSubscribers('user_updated', {
          type: 'user_updated',
          userId,
          updatedBy: currentUserId,
          change: 'role_assigned',
          roleId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // DELETE /api/roles/:roleId/users/:userId - Remove role from user
  app.delete(
    '/:roleId/users/:userId',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const currentUserId = request.user.userId;

      if (!checkPermission(request, 'user.set_roles', reply)) return reply;

      const { roleId, userId } = request.params as { roleId: string; userId: string };

      // Personal Direct-access roles are rejected here (null → 404).
      const role = await loadLegacyRoleForGuard(roleId);

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      // Check if user has this role
      const userWithRole = await prisma.user.findFirst({
        where: {
          id: userId,
          roles: { some: { id: roleId } },
        },
      });

      if (!userWithRole) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_ASSIGNED, 'User does not have this role');
      }

      // Prevent self-removal: users cannot remove roles from themselves
      if (userId === currentUserId) {
        return apiError(reply, 403, ErrorCodes.ADMIN_SELF_MODIFICATION, 'Cannot remove roles from yourself');
      }

      const editor = await resolveGuardPrincipal(request);

      let roleName: string;
      try {
        const result = await runSerializableGrantRetry(prisma, async (tx) => {
          const client = tx as unknown as PrismaClient;
          const freshRole = await loadLegacyRoleForGuard(roleId, client);
          if (freshRole === null) {
            throw new RbacGuardError('Role not found', 404, ErrorCodes.ROLE_NOT_FOUND);
          }
          const userWithRole = await client.user.findFirst({
            where: { id: userId, roles: { some: { id: roleId } } },
          });
          if (!userWithRole) {
            throw new RbacGuardError('User does not have this role', 404, ErrorCodes.ROLE_NOT_ASSIGNED);
          }
          // Protected-account guard: removing a role from a protected member is
          // superuser-only; otherwise user.set_roles is required.
          await assertCanChangeUserAccess(client, editor, userId);
          // Protected-role membership is superuser-only too.
          if (await isProtectedRole(client, freshRole)) assertSuperuser(editor);
          // Role-diff guard: removals require editor coverage of the removed
          // grants on the same target (live principal ∧ API-key ceiling), using
          // the authoritative store for the current mode.
          const grants = await roleCoverageFootprint(freshRole, { client });
          assertGrantChangesCovered(editor, grants, [], await buildGrantCoverageContext(grants, client));
          const beforeHolders = await invariantHolderCounts(client);
          await client.user.update({
            where: { id: userId },
            data: { roles: { disconnect: { id: roleId } } },
          });
          await narrowAssignmentsForHolders(client, { userIds: [userId], roleIds: [roleId] });
          await assertInvariantHoldersRemain(client, beforeHolders);
          return { roleName: freshRole.name };
        });
        roleName = result.roleName;
      } catch (err) {
        if (respondRbacGuard(reply, err)) return reply;
        throw err;
      }

      invalidateUserPermissions(userId);
      invalidateAdminUserCache(userId);
      invalidateNodeAccessCache(userId);
      emitPermissionsUpdated(app, userId);
      await revokeSftpForUser(userId);
      // Keep the derived better-auth User.role column in sync (TARGET §2.10b).
      await syncUserAdminRoleColumn(userId);

      await createAuditLog(currentUserId, {
        request,
        action: 'user.role.remove',
        resource: 'user',
        resourceId: userId,
        details: { roleId, roleName },
      });

      reply.send({ success: true });

      // Broadcast user_updated event (role removed)
      const wsGatewayRoleRemove = (app as any).wsGateway;
      if (wsGatewayRoleRemove?.pushToAdminSubscribers) {
        wsGatewayRoleRemove.pushToAdminSubscribers('user_updated', {
          type: 'user_updated',
          userId,
          updatedBy: currentUserId,
          change: 'role_removed',
          roleId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // GET /api/users/:userId/roles - Get user roles
  app.get(
    '/users/:userId/roles',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPermission(request, 'user.read', reply)) return reply;

      const { userId } = request.params as { userId: string };

      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          username: true,
          roles: {
            select: {
              id: true,
              name: true,
              description: true,
              permissions: true,
            },
          },
        },
      });

      if (!user) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }

      // Also return aggregated permissions from all roles
      const permissions = await getUserPermissions(prisma, userId);

      return reply.send(serialize({
        success: true,
        data: {
          user: {
            id: user.id,
            email: user.email,
            username: user.username,
          },
          roles: user.roles,
          permissions: Array.from(permissions),
        },
      }));
    }
  );

  // GET /api/roles/permissions-catalog - Serve the canonical permission
  // catalog to the role editor (frontend dependency, TARGET §3). Any
  // role read/create/update holder (hasGrant) — admin bits included.
  app.get(
    '/permissions-catalog',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const perms: string[] = request.user?.permissions ?? [];
      const allowed = ['role.read', 'role.create', 'role.update'].some((p) =>
        hasGrant(perms, p)
      );
      if (!allowed) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, 'Insufficient permissions');
      }

      // Built-in categories first, then one extra category for the custom
      // tokens enabled plugins declare — otherwise they are unassignable.
      const pluginCategory = buildPluginPermissionCategory(pluginLoader);

      return reply.send({
        success: true,
        data: pluginCategory ? [...PERMISSION_CATEGORIES, pluginCategory] : PERMISSION_CATEGORIES,
      });
    }
  );

  // GET /api/roles/presets - Get available role presets
  app.get(
    '/presets',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPermission(request, 'role.read', reply)) return reply;

      return reply.send({
        success: true,
        data: Object.entries(PERMISSION_PRESETS).map(([key, preset]) => ({
          key,
          ...preset,
        })),
      });
    }
  );

  // GET /api/roles/:roleId/nodes - Get nodes assigned to a role
  app.get(
    '/:roleId/nodes',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkPermission(request, 'node.read', reply)) return reply;

      const { roleId } = request.params as { roleId: string };

      const role = await prisma.role.findFirst({
        where: { id: roleId, personalForUserId: null },
      });

      if (!role) {
        return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, 'Role not found');
      }

      if (await rbacGrantsOnly(prisma)) {
        // Grants mode lists only grants-mode NodeAssignment rows (unexpired) —
        // the same store the assignment DELETE/PATCH routes accept, so every
        // listed assignmentId is actionable. node_servers RoleGrant rows are
        // scope grants, not assignments, and are never folded into this list.
        const { wildcard, specific } = await getGrantsRoleNodeAssignments(prisma, role);
        if (wildcard) {
          const allNodes = await prisma.node.findMany({
            select: {
              id: true,
              name: true,
              description: true,
              isOnline: true,
              location: { select: { id: true, name: true } },
            },
          });
          const nodes = allNodes.map((node) => ({
            ...node,
            assignmentId: wildcard.id,
            assignedAt: wildcard.assignedAt,
            expiresAt: wildcard.expiresAt,
            isWildcard: true,
          }));
          return reply.send(serialize({
            success: true,
            data: nodes,
            hasWildcard: true,
            wildcardAssignmentId: wildcard.id,
          }));
        }
        const entries = new Map<string, { id: string; assignedAt: Date; expiresAt: Date | null }>();
        for (const assignment of specific) {
          if (assignment.nodeId === null) continue;
          entries.set(assignment.nodeId, {
            id: assignment.id,
            assignedAt: assignment.assignedAt,
            expiresAt: assignment.expiresAt,
          });
        }
        const nodeIds = [...entries.keys()];
        const nodeRows = nodeIds.length > 0
          ? await prisma.node.findMany({
              where: { id: { in: nodeIds } },
              select: {
                id: true,
                name: true,
                description: true,
                isOnline: true,
                location: { select: { id: true, name: true } },
              },
            })
          : [];
        const nodesById = new Map(nodeRows.map((node) => [node.id, node]));
        const nodes = nodeIds.flatMap((nodeId) => {
          const node = nodesById.get(nodeId);
          const entry = entries.get(nodeId);
          if (node === undefined || entry === undefined) return [];
          return [{
            ...node,
            assignmentId: entry.id,
            assignedAt: entry.assignedAt,
            expiresAt: entry.expiresAt,
          }];
        });
        return reply.send(serialize({
          success: true,
          data: nodes,
          hasWildcard: false,
        }));
      }

      // Check for wildcard assignment first
      const wildcardAssignment = await prisma.nodeAssignment.findFirst({
        where: {
          grantsMode: false,
          roleId,
          nodeId: null,
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
      });

      // If wildcard exists, return all nodes with wildcard indicator
      if (wildcardAssignment) {
        const allNodes = await prisma.node.findMany({
          select: {
            id: true,
            name: true,
            description: true,
            isOnline: true,
            location: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        });

        const nodes = allNodes.map((node) => ({
          ...node,
          assignmentId: wildcardAssignment.id,
          assignedAt: wildcardAssignment.assignedAt,
          expiresAt: wildcardAssignment.expiresAt,
          isWildcard: true,
        }));

        return reply.send(serialize({
          success: true,
          data: nodes,
          hasWildcard: true,
          wildcardAssignmentId: wildcardAssignment.id,
        }));
      }

      // Get all nodes assigned to this role (specific nodes)
      const assignments = await prisma.nodeAssignment.findMany({
        where: {
          grantsMode: false,
          roleId,
          nodeId: { not: null },
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
        include: {
          node: {
            select: {
              id: true,
              name: true,
              description: true,
              isOnline: true,
              location: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
        },
      });

      const nodes = assignments.map((a) => ({
        ...a.node,
        assignmentId: a.id,
        assignedAt: a.assignedAt,
        expiresAt: a.expiresAt,
      }));

      return reply.send(serialize({
        success: true,
        data: nodes,
        hasWildcard: false,
      }));
    }
  );

  // GET /api/users/:userId/nodes - Get nodes accessible to a user
  app.get(
    '/users/:userId/nodes',
    { onRequest: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const currentUserId = request.user.userId;

      // Users can view their own accessible nodes
      if (currentUserId !== (request.params as any).userId) {
        if (!checkPermission(request, 'node.read', reply)) return reply;
      }

      const { userId } = request.params as { userId: string };

      const user = await prisma.user.findUnique({
        where: { id: userId },
      });

      if (!user) {
        return apiError(reply, 404, ErrorCodes.ADMIN_USER_NOT_FOUND, 'User not found');
      }

      if (await rbacGrantsOnly(prisma)) {
        const { wildcard, assignments } = await getGrantsUserNodeAssignments(prisma, userId);
        if (wildcard) {
          const allNodes = await prisma.node.findMany({
            omit: { secret: true },
            include: {
              location: { select: { id: true, name: true } },
            },
          });
          const nodesWithAssignments = allNodes.map((node) => ({
            ...node,
            assignments: [{
              id: wildcard.id,
              userId: wildcard.userId,
              roleId: wildcard.roleId,
              roleName: wildcard.roleName,
              assignedBy: wildcard.assignedBy,
              assignedAt: wildcard.assignedAt,
              expiresAt: wildcard.expiresAt,
              source: wildcard.source,
            }],
          }));
          return reply.send(serialize({
            success: true,
            data: nodesWithAssignments,
            hasWildcard: true,
            wildcardSource: wildcard.source === 'user' ? 'user' : 'role',
          }));
        }
        const specific = assignments.filter((assignment) => assignment.nodeId !== null);
        const nodeIds = [...new Set(specific.map((assignment) => assignment.nodeId).filter((id): id is string => id !== null))];
        const nodeRows = nodeIds.length > 0
          ? await prisma.node.findMany({
              where: { id: { in: nodeIds } },
              omit: { secret: true },
              include: {
                location: { select: { id: true, name: true } },
              },
            })
          : [];
        const nodesWithAssignments = nodeRows.map((node) => {
          const nodeAssignments = specific
            .filter((assignment) => assignment.nodeId === node.id)
            .map((assignment) => ({
              id: assignment.id,
              userId: assignment.userId,
              roleId: assignment.roleId,
              roleName: assignment.roleName,
              assignedBy: assignment.assignedBy,
              assignedAt: assignment.assignedAt,
              expiresAt: assignment.expiresAt,
              source: assignment.source,
            }));
          return { ...node, assignments: nodeAssignments };
        });
        return reply.send(serialize({
          success: true,
          data: nodesWithAssignments,
          hasWildcard: false,
        }));
      }

      // Get user's roles
      const userRoleIds = (await prisma.role.findMany({
        where: {
          users: {
            some: { id: userId },
          },
        },
        select: { id: true },
      })).map((r) => r.id);

      // Check for wildcard assignment (direct or role-based)
      const directWildcard = await prisma.nodeAssignment.findFirst({
        where: {
          grantsMode: false,
          userId,
          nodeId: null,
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
      });

      const roleWildcard = await prisma.nodeAssignment.findFirst({
        where: {
          grantsMode: false,
          roleId: { in: userRoleIds },
          nodeId: null,
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
      });

      const wildcardAssignment = directWildcard || roleWildcard;

      // If wildcard exists, return all nodes
      if (wildcardAssignment) {
        // Get role name if wildcard is from a role
        let roleName: string | null = null;
        if (roleWildcard) {
          const role = await prisma.role.findUnique({
            where: { id: roleWildcard.roleId || '' },
            select: { name: true },
          });
          roleName = role?.name ?? null;
        }

        const allNodes = await prisma.node.findMany({
          omit: { secret: true },
          include: {
            location: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        });

        const nodesWithAssignments = allNodes.map((node) => ({
          ...node,
          assignments: [{
            id: wildcardAssignment.id,
            userId: wildcardAssignment.userId,
            roleId: wildcardAssignment.roleId,
            roleName: roleName,
            assignedBy: wildcardAssignment.assignedBy,
            assignedAt: wildcardAssignment.assignedAt,
            expiresAt: wildcardAssignment.expiresAt,
            source: wildcardAssignment.userId ? 'user' : 'role',
          }],
        }));

        return reply.send(serialize({
          success: true,
          data: nodesWithAssignments,
          hasWildcard: true,
          wildcardSource: wildcardAssignment.userId ? 'user' : 'role',
        }));
      }

      // Get all node assignments for this user (direct + role-based)
      const allAssignments = await prisma.nodeAssignment.findMany({
        where: {
          grantsMode: false,
          nodeId: { not: null },
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
        include: {
          node: {
            select: {
              id: true,
              name: true,
              description: true,
              isOnline: true,
              location: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
          role: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      });

      // Filter assignments that apply to this user
      const applicableAssignments = allAssignments.filter((a) => {
        if (a.userId === userId) return true;
        if (a.roleId && userRoleIds.includes(a.roleId)) return true;
        return false;
      });

      // Get unique node details
      const nodeIds = [...new Set(applicableAssignments.map((a) => a.nodeId).filter(id => id !== null))];
      const nodes = await prisma.node.findMany({
        where: {
          id: { in: nodeIds },
        },
        omit: { secret: true },
        include: {
          location: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      });

      // Add assignment info to each node
      const nodesWithAssignments = nodes.map((node) => {
        const nodeAssignments = applicableAssignments
          .filter((a) => a.nodeId === node.id)
          .map((a) => ({
            id: a.id,
            userId: a.userId,
            roleId: a.roleId,
            roleName: a.role?.name || null,
            assignedBy: a.assignedBy,
            assignedAt: a.assignedAt,
            expiresAt: a.expiresAt,
            source: a.userId ? 'user' : 'role',
          }));
        return {
          ...node,
          assignments: nodeAssignments,
        };
      });

      return reply.send(serialize({
        success: true,
        data: nodesWithAssignments,
        hasWildcard: false,
      }));
    }
  );
}
