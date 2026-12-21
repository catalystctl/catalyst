import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { createApiKey, deleteApiKey as deleteApiKeyService, updateApiKey as updateApiKeyService } from "../services/api-key-service.js";
import { PERMISSION_CATEGORIES, hasPermission } from "../lib/permissions-catalog.js";
import { serialize } from '../utils/serialize.js';
import { captureSystemError } from "../services/error-logger.js";
import { createAuditLog } from "../middleware/audit.js";
import { ErrorCodes } from "../shared-types.js";
import { formatZodIssues } from "../lib/validation.js";
import { normalizeForWrite } from "../lib/rbac/normalize.js";
import type { CoverageContext } from "../lib/rbac/check.js";
import type { GrantWriteInput, ServerTarget } from "../lib/rbac/types.js";
import {
  apiKeyEditorPrincipal,
  decideKeyMint,
  keyGrantExpiryIssue,
  keyGrantsToJson,
  keyMintGrantInputs,
  type KeyGrantJson,
} from "../lib/api-key-rbac.js";
import {
  apiKeyEnvelopeSchema,
  apiKeyListEnvelopeSchema,
  successDataArraySchema,
  successDataObjectSchema,
  successDataStringArraySchema,
  successMessageSchema,
  validatedResponse,
} from "../lib/response-validation.js";

const keyGrantSchema = z.object({
  scope: z.enum(['panel', 'node', 'node_servers', 'server']),
  nodeId: z.string().min(1).nullable().optional(),
  serverId: z.string().min(1).nullable().optional(),
  permissions: z.array(z.string().min(1)).min(1).max(200),
  // Accepted by the schema so the C12 rejection below can name the field;
  // grant-level expiry inside apikey.grants is never stored.
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
});

const createApiKeySchema = z.object({
  name: z.string().min(1).max(100),
  // Cross-user mint target; defaults to the authenticated user. Cross-user
  // minting is superuser-only (ruling C11).
  userId: z.string().min(1).optional(),
  expiresIn: z.number().min(3600).max(31536000).optional(),
  allPermissions: z.boolean().optional().default(false),
  permissions: z.array(z.string()).optional().default([]),
  grants: z.array(keyGrantSchema).max(1000).optional(),
  metadata: z.record(z.string(), z.any()).optional(),
  rateLimitMax: z.number().min(1).max(10000).default(100),
  rateLimitTimeWindow: z.number().min(1000).max(3600000).default(60000),
});

const updateApiKeySchema = z.object({
  name: z.string().min(1).max(100).optional(),
  enabled: z.boolean().optional(),
  rateLimitMax: z.number().int().min(1).max(10000).optional(),
  rateLimitTimeWindow: z.number().int().min(1000).max(3600000).optional(),
});

export async function apiKeyRoutes(app: FastifyInstance) {
  const authenticate = (app as any).authenticate;

  // User-scoped global event for the key owner (profile API keys list).
  const pushApiKeysChanged = (ownerUserId: string | null | undefined): void => {
    if (!ownerUserId) return;
    try {
      const wsGateway = app.wsGateway;
      if (typeof wsGateway?.pushToGlobalSubscribers === 'function') {
        void Promise.resolve(
          wsGateway.pushToGlobalSubscribers('api_keys_changed', {
            type: 'api_keys_changed',
            userId: ownerUserId,
            timestamp: Date.now(),
          }),
        ).catch(() => {});
      }
    } catch { /* best-effort */ }
  };
  // Middleware: authenticate + check apikey.write (create/rename/enable/revoke
  // own keys). hasPermission evaluates the live principal (user AND key
  // ceiling on the same panel target) when authentication attached one.
  const requireApiKeyWrite = async (request: any, reply: any) => {
    if (!hasPermission(request, 'apikey.write')) {
      return reply.status(403).send({ success: false, error: "Requires apikey.write permission", code: ErrorCodes.PERMISSION_DENIED });
    }
  };

  // Read gate for the admin API-keys page: apikey.read covers a user's own
  // keys; apikey.read_all is the explicit grant for viewing other users'
  // keys (legacy admin.read expands to both through the adapter).
  const requireApiKeyRead = async (request: any, reply: any) => {
    if (!hasPermission(request, 'apikey.read') && !hasPermission(request, 'apikey.read_all')) {
      return reply.status(403).send({ success: false, error: "Requires apikey.read permission", code: ErrorCodes.PERMISSION_DENIED });
    }
  };

  const canReadAllKeys = (request: { user?: unknown }): boolean => hasPermission(request, 'apikey.read_all');

  // Design §13.11: editing or deleting another user's key needs
  // apikey.read_all + apikey.write + user.update on the live principal
  // (user AND key ceiling). The write gate already requires apikey.write.
  const canManageOtherUsersKeys = (request: { user?: unknown }): boolean =>
    hasPermission(request, 'apikey.read_all') &&
    hasPermission(request, 'apikey.write') &&
    hasPermission(request, 'user.update');

  // Entity existence for normalizeForWrite: scoped key grants may only
  // reference nodes/servers that exist.
  const buildExistsCallback = async (inputs: readonly GrantWriteInput[]) => {
    const nodeIds = [...new Set(inputs.map((input) => input.nodeId).filter((id): id is string => Boolean(id)))];
    const serverIds = [...new Set(inputs.map((input) => input.serverId).filter((id): id is string => Boolean(id)))];
    const [nodes, servers] = await Promise.all([
      nodeIds.length > 0 ? prisma.node.findMany({ where: { id: { in: nodeIds } }, select: { id: true } }) : [],
      serverIds.length > 0 ? prisma.server.findMany({ where: { id: { in: serverIds } }, select: { id: true } }) : [],
    ]);
    const nodeSet = new Set(nodes.map((node) => node.id));
    const serverSet = new Set(servers.map((server) => server.id));
    return ({ kind, id }: { kind: 'node' | 'server'; id: string }): boolean =>
      kind === 'node' ? nodeSet.has(id) : serverSet.has(id);
  };

  // Server targets for the target-aware coversGrant coverage check.
  const buildCoverageContext = async (grants: readonly { scope: string; serverId: string | null }[]): Promise<CoverageContext> => {
    const serverIds = [...new Set(
      grants.filter((grant) => grant.scope === 'server').map((grant) => grant.serverId).filter((id): id is string => Boolean(id)),
    )];
    const servers = serverIds.length > 0
      ? await prisma.server.findMany({
          where: { id: { in: serverIds } },
          select: { id: true, nodeId: true, ownerId: true },
        })
      : [];
    const byId = new Map<string, ServerTarget>(servers.map((server) => [server.id, server]));
    return { getServerTarget: (serverId: string) => byId.get(serverId) };
  };

  const NO_SERVER_CONTEXT: CoverageContext = { getServerTarget: () => undefined };

  // ── GET /permissions-catalog ──
  // Returns the full list of permission categories + individual permissions.
  // Used by the frontend to render the permission selector.
  app.get("/api/admin/api-keys/permissions-catalog", {
    schema: { summary: "List API-key permissions", tags: ["API keys"], response: { 200: { type: "object", additionalProperties: true } } },
    preHandler: [authenticate, requireApiKeyRead],
    preSerialization: validatedResponse(successDataArraySchema, 'ApiKeyPermissionsResponse'),
  }, async (_request, reply) => {
    return reply.send({ success: true, data: PERMISSION_CATEGORIES });
  });

  // ── GET /my-permissions ──
  // Returns the current user's effective permissions (resolved from roles).
  // Used by the frontend to cap what permissions can be granted to an API key.
  app.get("/api/admin/api-keys/my-permissions", {
    schema: { summary: "Get effective API-key permissions", tags: ["API keys"], response: { 200: { type: "object", additionalProperties: true } } },
    preHandler: [authenticate, requireApiKeyRead],
    preSerialization: validatedResponse(successDataStringArraySchema, 'ApiKeyMyPermissionsResponse'),
  }, async (request: any, reply) => {
    const permissions: string[] = request.user.permissions ?? [];
    return reply.send({ success: true, data: permissions });
  });

  // ── POST / ──
  // Create a new API key with optional permission scoping.
  app.post("/api/admin/api-keys", {
     schema: { summary: "Create an API key", tags: ["API keys"], body: {}, response: { 200: { type: "object", additionalProperties: true }, 400: { type: "object", additionalProperties: true }, 403: { type: "object", additionalProperties: true }, 404: { type: "object", additionalProperties: true }, 500: { type: "object", additionalProperties: true } } },
    preHandler: [authenticate, requireApiKeyWrite],
    config: { requiredPermission: null, keyScopeExemptReason: 'target-aware API-key mint coverage and live principal checks in the handler' },
    preSerialization: validatedResponse(apiKeyEnvelopeSchema, 'ApiKeyCreateResponse'),
  }, async (request: any, reply) => {
    try {
      const parsed = createApiKeySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: "Invalid request body",
          code: ErrorCodes.VALIDATION_ERROR,
          details: formatZodIssues(parsed.error.issues),
        });
      }
      const body = parsed.data;
      const actorUserId = request.user.userId;
      const targetUserId = body.userId ?? actorUserId;
      const viaApiKey = Boolean(request.user.apiKeyId);

      if (targetUserId !== actorUserId) {
        const target = await prisma.user.findUnique({ where: { id: targetUserId }, select: { id: true } });
        if (!target) {
          return reply.status(404).send({ success: false, error: "User not found", code: ErrorCodes.USER_NOT_FOUND });
        }
      }

      // C10/C11: the editor is the live user AND the request's key ceiling,
      // evaluated on the same target for every check below.
      const editor = apiKeyEditorPrincipal(request.user);

      let grantsJson: KeyGrantJson[] | null = null;
      let flatPermissions: string[] = [];

      if (body.allPermissions) {
        // C11: a session user may mint an allPermissions key for themselves;
        // cross-user and every other all-permission mint is superuser-only.
        const decision = decideKeyMint(editor, {
          actorUserId,
          targetUserId,
          viaApiKey,
          allPermissions: true,
          grants: [],
        }, NO_SERVER_CONTEXT);
        if (!decision.ok) {
          return reply.status(decision.status).send({
            success: false,
            error: decision.message,
            code: decision.code,
          });
        }
      } else {
        // C12: grant-level expiry inside apikey.grants is rejected; the key
        // row's expiresAt (expiresIn) is the only key expiry.
        const expiryIssue = keyGrantExpiryIssue(body.grants ?? []);
        if (expiryIssue) {
          return reply.status(400).send({
            success: false,
            error: expiryIssue,
            code: ErrorCodes.VALIDATION_ERROR,
          });
        }

        // Scoped mint: map the flat permissions and the target-aware grants
        // to grant inputs, normalize them (exact canonical values, existing
        // targets only), then require editor coverage on the same target.
        const grantInputs = keyMintGrantInputs({
          permissions: body.permissions,
          grants: (body.grants ?? []).map((grant) => ({
            scope: grant.scope,
            nodeId: grant.nodeId ?? null,
            serverId: grant.serverId ?? null,
            permissions: grant.permissions,
            expiresAt: grant.expiresAt ? new Date(grant.expiresAt) : null,
          })),
        });
        const exists = await buildExistsCallback(grantInputs);
        const normalized = normalizeForWrite(grantInputs, { exists });
        if (!normalized.ok) {
          const reported = normalized.issues.map((issue) => issue.permission).filter((value): value is string => Boolean(value));
          return reply.status(400).send({
            success: false,
            error: `Invalid permissions: ${normalized.issues.map((issue) => issue.message).join('; ')}`,
            code: ErrorCodes.VALIDATION_ERROR,
            params: { permissions: reported.join(', ') },
          });
        }
        const context = await buildCoverageContext(normalized.grants);
        const decision = decideKeyMint(editor, {
          actorUserId,
          targetUserId,
          viaApiKey,
          allPermissions: false,
          grants: normalized.grants,
        }, context);
        if (!decision.ok) {
          return reply.status(decision.status).send({
            success: false,
            error: decision.message,
            code: decision.code,
            params: { permissions: decision.uncovered.join(', ') },
          });
        }
        grantsJson = keyGrantsToJson(normalized.grants);
        flatPermissions = [...new Set([
          ...body.permissions,
          ...(body.grants ?? []).flatMap((grant) => grant.permissions),
        ])];
      }

      const apiKeyData = await createApiKey({
        name: body.name,
        userId: targetUserId,
        expiresIn: body.expiresIn,
        allPermissions: body.allPermissions,
        permissions: body.allPermissions ? [] : flatPermissions,
        grants: body.allPermissions ? null : grantsJson,
        metadata: body.metadata,
        rateLimitEnabled: true,
        rateLimitMax: body.rateLimitMax,
        rateLimitTimeWindow: body.rateLimitTimeWindow,
      });

      // Audit log
      await createAuditLog(actorUserId, {
        action: "api_key.create",
        resource: "apikey",
        resourceId: apiKeyData.id,
        request,
        details: {
          name: body.name,
          allPermissions: body.allPermissions,
          permissionCount: body.allPermissions ? -1 : flatPermissions.length,
          permissions: body.allPermissions ? ['*'] : flatPermissions,
          grantCount: grantsJson?.length ?? 0,
          ...(targetUserId !== actorUserId ? { targetUserId } : {}),
          expiresAt: apiKeyData.expiresAt,
          rateLimitEnabled: true,
          rateLimitMax: body.rateLimitMax,
          rateLimitTimeWindow: body.rateLimitTimeWindow,
          hasMetadata: Boolean(body.metadata && Object.keys(body.metadata || {}).length),
        },
      });

      // Broadcast api_key_created event
      const wsGatewayApiKeyCreated = (app as any).wsGateway;
      if (wsGatewayApiKeyCreated?.pushToAdminSubscribers) {
        wsGatewayApiKeyCreated.pushToAdminSubscribers('api_key_created', {
          type: 'api_key_created',
          keyId: apiKeyData.id,
          keyName: body.name,
          createdBy: request.user.userId,
          timestamp: new Date().toISOString(),
        });
      }
      pushApiKeysChanged(targetUserId);

      return reply.send(serialize({ success: true, data: apiKeyData }));
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'ApiKeyRoutes',
        message: error?.message || 'Failed to create API key',
        stack: error?.stack,
        metadata: { context: 'api_key_create' },
      }).catch(() => {});
      request.log.error(error, "Failed to create API key");
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to create API key",
        code: ErrorCodes.INTERNAL_ERROR,
      });
    }
  });

  // ── GET / ──
  // List API keys. Holders of apikey.read_all see all keys; everyone else is
  // scoped to their own keys to prevent enumeration of other users' keys.
  app.get("/api/admin/api-keys", {
    schema: { summary: "List API keys", tags: ["API keys"], response: { 200: { type: "object", additionalProperties: true }, 500: { type: "object", additionalProperties: true } } },
    preHandler: [authenticate, requireApiKeyRead],
    preSerialization: validatedResponse(apiKeyListEnvelopeSchema, 'ApiKeyListResponse'),
  }, async (request: any, reply) => {
    try {
      const canListAll = canReadAllKeys(request);
      const apiKeys = await prisma.apikey.findMany({
        ...(canListAll ? {} : { where: { userId: request.user.userId } }),
        select: {
          id: true,
          name: true,
          prefix: true,
          start: true,
          enabled: true,
          expiresAt: true,
          lastRequest: true,
          requestCount: true,
          remaining: true,
          rateLimitMax: true,
          rateLimitTimeWindow: true,
          allPermissions: true,
          permissions: true,
          metadata: true,
          createdAt: true,
          updatedAt: true,
          userId: true,
          user: {
            select: { id: true, username: true, email: true },
          },
        },
        orderBy: { createdAt: "desc" },
      });

      return reply.send(serialize({ success: true, data: apiKeys }));
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'ApiKeyRoutes',
        message: error?.message || 'Failed to list API keys',
        stack: error?.stack,
        metadata: { context: 'api_key_list' },
      }).catch(() => {});
      request.log.error(error, "Failed to list API keys");
      return reply.status(500).send({ success: false, error: "Failed to list API keys", code: ErrorCodes.INTERNAL_ERROR });
    }
  });

  // ── GET /:id ──
  app.get<{ Params: { id: string } }>("/api/admin/api-keys/:id", {
    preHandler: [authenticate, requireApiKeyRead],
    preSerialization: validatedResponse(apiKeyEnvelopeSchema, 'ApiKeyGetResponse'),
  }, async (request: any, reply) => {
    try {
      const { id } = request.params;
      const apiKey = await prisma.apikey.findUnique({
        where: { id },
        select: {
          id: true, name: true, prefix: true, start: true, enabled: true,
          expiresAt: true, lastRequest: true, requestCount: true, remaining: true,
          rateLimitMax: true, rateLimitTimeWindow: true,
          allPermissions: true, permissions: true, metadata: true,
          createdAt: true, updatedAt: true, userId: true,
        },
      });

      if (!apiKey) {
        return reply.status(404).send({ success: false, error: "API key not found", code: ErrorCodes.API_KEY_NOT_FOUND });
      }

      // Non-read_all holders may only read their own keys.
      if (apiKey.userId !== request.user.userId && !canReadAllKeys(request)) {
        return reply.status(403).send({ success: false, error: "Requires apikey.read_all permission", code: ErrorCodes.PERMISSION_DENIED });
      }

      return reply.send(serialize({ success: true, data: apiKey }));
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'ApiKeyRoutes',
        message: error?.message || 'Failed to get API key',
        stack: error?.stack,
        metadata: { context: 'api_key_get' },
      }).catch(() => {});
      request.log.error(error, "Failed to get API key");
      return reply.status(500).send({ success: false, error: "Failed to get API key", code: ErrorCodes.INTERNAL_ERROR });
    }
  });

  // ── PATCH /:id ──
  app.patch<{ Params: { id: string } }>("/api/admin/api-keys/:id", {
    preHandler: [authenticate, requireApiKeyWrite],
    preSerialization: validatedResponse(apiKeyEnvelopeSchema, 'ApiKeyUpdateResponse'),
  }, async (request: any, reply) => {
    try {
      const { id } = request.params;
      const parsed = updateApiKeySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: "Invalid request body",
          code: ErrorCodes.VALIDATION_ERROR,
          details: formatZodIssues(parsed.error.issues),
        });
      }
      const body = parsed.data;

      const existing = await prisma.apikey.findUnique({
        where: { id },
        select: { userId: true },
      });
      if (!existing) {
        return reply.status(404).send({ success: false, error: "API key not found", code: ErrorCodes.API_KEY_NOT_FOUND });
      }

      // Design §13.11: another user's key needs apikey.read_all + apikey.write
      // + user.update on the live principal (user AND key ceiling).
      if (existing.userId !== request.user.userId && !canManageOtherUsersKeys(request)) {
        return reply.status(403).send({ success: false, error: "Requires apikey.read_all, apikey.write and user.update permission", code: ErrorCodes.PERMISSION_DENIED });
      }

      const apiKey = await updateApiKeyService(id, body);

      if (!apiKey) {
        return reply.status(404).send({ success: false, error: "API key not found", code: ErrorCodes.API_KEY_NOT_FOUND });
      }

      await createAuditLog(request.user.userId, {
        action: "api_key.update",
        resource: "apikey",
        resourceId: id,
        request,
        details: {
          name: apiKey.name,
          changes: body,
          changedFields: Object.keys(body || {}),
        },
      });

      // Broadcast api_key_updated event
      const wsGatewayApiKeyUpdated = (app as any).wsGateway;
      if (wsGatewayApiKeyUpdated?.pushToAdminSubscribers) {
        wsGatewayApiKeyUpdated.pushToAdminSubscribers('api_key_updated', {
          type: 'api_key_updated',
          keyId: apiKey.id,
          keyName: apiKey.name,
          updatedBy: request.user.userId,
          timestamp: new Date().toISOString(),
        });
      }
      pushApiKeysChanged(apiKey.userId);

      return reply.send(serialize({ success: true, data: apiKey }));
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'ApiKeyRoutes',
        message: error?.message || 'Failed to update API key',
        stack: error?.stack,
        metadata: { context: 'api_key_update' },
      }).catch(() => {});
      request.log.error(error, "Failed to update API key");
      return reply.status(500).send({ success: false, error: "Failed to update API key", code: ErrorCodes.INTERNAL_ERROR });
    }
  });

  // ── DELETE /:id ──
  app.delete<{ Params: { id: string } }>("/api/admin/api-keys/:id", {
    preHandler: [authenticate, requireApiKeyWrite],
    preSerialization: validatedResponse(successMessageSchema, 'ApiKeyDeleteResponse'),
  }, async (request: any, reply) => {
    try {
      const { id } = request.params;
      const apiKey = await prisma.apikey.findUnique({
        where: { id },
        select: {
          userId: true,
          name: true,
          // Better Auth apikey model may not expose these; keep best-effort.
          metadata: true,
        },
      });

      if (!apiKey) {
        return reply.status(404).send({ success: false, error: "API key not found", code: ErrorCodes.API_KEY_NOT_FOUND });
      }

      // Design §13.11: another user's key needs apikey.read_all + apikey.write
      // + user.update on the live principal (user AND key ceiling).
      if (apiKey.userId !== request.user.userId && !canManageOtherUsersKeys(request)) {
        return reply.status(403).send({ success: false, error: "Requires apikey.read_all, apikey.write and user.update permission", code: ErrorCodes.PERMISSION_DENIED });
      }

      await deleteApiKeyService(id);

      await createAuditLog(request.user.userId, {
        action: "api_key.delete",
        resource: "apikey",
        resourceId: id,
        request,
        details: {
          name: apiKey.name,
          metadata: apiKey.metadata ?? undefined,
        },
      });

      // Broadcast api_key_deleted event
      const wsGatewayApiKeyDeleted = (app as any).wsGateway;
      if (wsGatewayApiKeyDeleted?.pushToAdminSubscribers) {
        wsGatewayApiKeyDeleted.pushToAdminSubscribers('api_key_deleted', {
          type: 'api_key_deleted',
          keyId: id,
          keyName: apiKey.name,
          deletedBy: request.user.userId,
          timestamp: new Date().toISOString(),
        });
      }
      pushApiKeysChanged(apiKey.userId);

      return reply.send({ success: true, message: "API key deleted successfully" });
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'ApiKeyRoutes',
        message: error?.message || 'Failed to delete API key',
        stack: error?.stack,
        metadata: { context: 'api_key_delete' },
      }).catch(() => {});
      request.log.error(error, "Failed to delete API key");
      return reply.status(500).send({ success: false, error: "Failed to delete API key", code: ErrorCodes.INTERNAL_ERROR });
    }
  });

  // ── GET /:id/usage ──
  // Read-only: apikey.read holders scoped to their own keys; apikey.read_all
  // holders may view any key's usage.
  app.get<{ Params: { id: string } }>("/api/admin/api-keys/:id/usage", {
    preHandler: [authenticate, requireApiKeyRead],
    preSerialization: validatedResponse(successDataObjectSchema, 'ApiKeyUsageResponse'),
  }, async (request: any, reply) => {
    try {
      const { id } = request.params;
      const apiKey = await prisma.apikey.findUnique({
        where: { id },
        select: {
          userId: true,
          requestCount: true, remaining: true, lastRequest: true,
          rateLimitMax: true, rateLimitTimeWindow: true, createdAt: true,
        },
      });

      if (!apiKey) {
        return reply.status(404).send({ success: false, error: "API key not found", code: ErrorCodes.API_KEY_NOT_FOUND });
      }

      // Non-read_all holders may only view usage of their own keys.
      if (apiKey.userId !== request.user.userId && !canReadAllKeys(request)) {
        return reply.status(403).send({ success: false, error: "Requires apikey.read_all permission", code: ErrorCodes.PERMISSION_DENIED });
      }

      return reply.send(serialize({
        success: true,
        data: {
          totalRequests: apiKey.requestCount || 0,
          remaining: apiKey.remaining,
          lastUsed: apiKey.lastRequest,
          rateLimit: { max: apiKey.rateLimitMax, windowMs: apiKey.rateLimitTimeWindow },
          createdAt: apiKey.createdAt,
        },
      }));
    } catch (error: any) {
      captureSystemError({
        level: 'error',
        component: 'ApiKeyRoutes',
        message: error?.message || 'Failed to get API key usage',
        stack: error?.stack,
        metadata: { context: 'api_key_usage' },
      }).catch(() => {});
      request.log.error(error, "Failed to get API key usage");
      return reply.status(500).send({ success: false, error: "Failed to get API key usage", code: ErrorCodes.INTERNAL_ERROR });
    }
  });
}
