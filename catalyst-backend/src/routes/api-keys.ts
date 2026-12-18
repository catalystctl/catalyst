import { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { createApiKey, deleteApiKey as deleteApiKeyService, updateApiKey as updateApiKeyService } from "../services/api-key-service.js";
import { PERMISSION_CATEGORIES, hasPermission, isAdmin, isValidPermission, resolveUserPermissionsLive } from "../lib/permissions-catalog.js";
import { hasGrant } from "../lib/permissions.js";
import { serialize } from '../utils/serialize.js';
import { captureSystemError } from "../services/error-logger.js";
import { createAuditLog } from "../middleware/audit.js";
import { ErrorCodes } from "../shared-types.js";
import { formatZodIssues } from "../lib/validation.js";
import {
  apiKeyEnvelopeSchema,
  apiKeyListEnvelopeSchema,
  successDataArraySchema,
  successDataObjectSchema,
  successDataStringArraySchema,
  successMessageSchema,
  validatedResponse,
} from "../lib/response-validation.js";

const createApiKeySchema = z.object({
  name: z.string().min(1).max(100),
  expiresIn: z.number().min(3600).max(31536000).optional(),
  allPermissions: z.boolean().optional().default(false),
  permissions: z.array(z.string()).optional().default([]),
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
  const isWriteAdmin = (request: any): boolean => {
    const perms: string[] = request.user?.permissions ?? [];
    return perms.includes("*") || perms.includes("admin.write");
  };

  // Middleware: authenticate + check apikey.write (create/rename/enable/revoke
  // own keys). Legacy apikey.manage satisfies it via LEGACY_ALIASES; cross-user
  // key admin stays admin.write-tier via the own-or-isWriteAdmin checks.
  const requireApiKeyWrite = async (request: any, reply: any) => {
    if (!hasPermission(request, 'apikey.write')) {
      return reply.status(403).send({ success: false, error: "Requires apikey.write permission", code: ErrorCodes.PERMISSION_DENIED });
    }
  };

  // Read gate for the admin API-keys page: apikey.read (or legacy
  // apikey.manage) holders plus read admins (admin.read — hasGrant treats
  // apikey.read as a read permission). Mutating routes stay behind
  // requireApiKeyWrite; list/GET handlers still scope non-admins to their
  // own keys.
  const requireApiKeyRead = async (request: any, reply: any) => {
    if (!hasPermission(request, 'apikey.read') && !isAdmin(request)) {
      return reply.status(403).send({ success: false, error: "Requires apikey.read permission", code: ErrorCodes.PERMISSION_DENIED });
    }
  };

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
     schema: { summary: "Create an API key", tags: ["API keys"], body: {}, response: { 200: { type: "object", additionalProperties: true }, 400: { type: "object", additionalProperties: true }, 403: { type: "object", additionalProperties: true }, 500: { type: "object", additionalProperties: true } } },
    preHandler: [authenticate, requireApiKeyWrite],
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
      const userId = request.user.userId;

      if (body.allPermissions) {
        // An allPermissions key resolves to the owner's LIVE role permissions.
        // A scoped API key must never widen beyond its own scope: it may mint
        // one only when its scope already covers every permission the owner
        // currently holds. A session-authenticated creator is unrestricted.
        if (request.user.apiKeyId) {
          const creatorPerms: string[] = request.user.permissions ?? [];
          const ownerPerms = await resolveUserPermissionsLive(userId);
          const creatorHasWildcard = creatorPerms.includes("*");
          const ownerHasWildcard = ownerPerms.includes("*");
          const uncovered =
            !creatorHasWildcard && ownerHasWildcard
              ? ["*"]
              : ownerPerms.filter((p) => !hasGrant(creatorPerms, p));
          if (uncovered.length > 0) {
            return reply.status(403).send({
              success: false,
              error: "Cannot grant an all-permissions key from a scoped API key",
              code: ErrorCodes.PERMISSION_DENIED,
            });
          }
        }
      } else {
        // Specific permissions: catalog-valid and not exceeding creator's
        // authority — hasGrant semantics so an admin.write-only creator can
        // scope keys to any concrete permission, and legacy apikey.manage
        // holders can grant the split values via aliases.
        const unknownPerms = body.permissions.filter((p) => !isValidPermission(p));
        if (unknownPerms.length > 0) {
          return reply.status(400).send({
            success: false,
            error: `Invalid permissions: ${unknownPerms.join(', ')}`,
            code: ErrorCodes.VALIDATION_ERROR,
            params: { permissions: unknownPerms.join(', ') },
          });
        }
        const creatorPerms: string[] = request.user.permissions ?? [];
        const invalidPerms = body.permissions.filter(
          (p) => !hasGrant(creatorPerms, p),
        );
        if (invalidPerms.length > 0) {
          return reply.status(403).send({
            success: false,
            error: `Cannot grant permissions you don't have: ${invalidPerms.join(', ')}`,
            code: ErrorCodes.PERMISSION_DENIED,
            params: { permissions: invalidPerms.join(', ') },
          });
        }
      }

      const apiKeyData = await createApiKey({
        name: body.name,
        userId,
        expiresIn: body.expiresIn,
        allPermissions: body.allPermissions,
        permissions: body.allPermissions ? [] : body.permissions,
        metadata: body.metadata,
        rateLimitEnabled: true,
        rateLimitMax: body.rateLimitMax,
        rateLimitTimeWindow: body.rateLimitTimeWindow,
      });

      // Audit log
      await createAuditLog(userId, {
        action: "api_key.create",
        resource: "apikey",
        resourceId: apiKeyData.id,
        request,
        details: {
          name: body.name,
          allPermissions: body.allPermissions,
          permissionCount: body.allPermissions ? -1 : body.permissions.length,
          permissions: body.allPermissions ? ['*'] : body.permissions,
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
      pushApiKeysChanged(userId);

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
  // List API keys. Admins (admin.read) see all keys; non-admin holders of
  // apikey.manage are scoped to their own keys to prevent enumeration of
  // other users' keys.
  app.get("/api/admin/api-keys", {
    schema: { summary: "List API keys", tags: ["API keys"], response: { 200: { type: "object", additionalProperties: true }, 500: { type: "object", additionalProperties: true } } },
    preHandler: [authenticate, requireApiKeyRead],
    preSerialization: validatedResponse(apiKeyListEnvelopeSchema, 'ApiKeyListResponse'),
  }, async (request: any, reply) => {
    try {
      const canListAll = isAdmin(request);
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

      // Non-admins may only read their own keys.
      if (apiKey.userId !== request.user.userId && !isAdmin(request)) {
        return reply.status(403).send({ success: false, error: "Requires admin.read permission", code: ErrorCodes.PERMISSION_DENIED });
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
      const body = updateApiKeySchema.parse(request.body);

      // Non-admins may only modify their own keys.
      if (!isWriteAdmin(request)) {
        const ownsKey = await prisma.apikey.findFirst({
          where: { id, userId: request.user.userId },
          select: { id: true },
        });
        if (!ownsKey) {
          const exists = await prisma.apikey.findUnique({ where: { id }, select: { id: true } });
          if (!exists) {
            return reply.status(404).send({ success: false, error: "API key not found", code: ErrorCodes.API_KEY_NOT_FOUND });
          }
          return reply.status(403).send({ success: false, error: "Requires admin.write permission", code: ErrorCodes.PERMISSION_DENIED });
        }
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

      // Non-admins may only delete their own keys.
      if (apiKey.userId !== request.user.userId && !isWriteAdmin(request)) {
        return reply.status(403).send({ success: false, error: "Requires admin.write permission", code: ErrorCodes.PERMISSION_DENIED });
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
  // Read-only: apikey.manage holders + read admins (admin.read) — the
  // in-handler own-or-admin check below scopes non-admins to their own keys.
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

      // Non-admins may only view usage of their own keys.
      if (apiKey.userId !== request.user.userId && !isAdmin(request)) {
        return reply.status(403).send({ success: false, error: "Requires admin.read permission", code: ErrorCodes.PERMISSION_DENIED });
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
