import { prisma } from '../db.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { hasGrant } from "../lib/permissions.js";
import { serialize } from '../utils/serialize.js';
import { apiError } from "../lib/http-error.js";
import { ErrorCodes } from "../shared-types.js";
import { flatPrincipalPermission } from "../lib/rbac/principal.js";
import { requestRbacPrincipal } from "../lib/rbac/request.js";

// There is no nest.* permission. Nests group templates, so nest reads follow
// template.read and nest mutations follow the matching template.* permission.
// The attached request Principal is authoritative when present (exact
// canonical match, intersected with the API-key ceiling); the flat-array
// hasGrant path is the legacy/test fallback for callers with no principal.
const ensureAnyPermission = (
  request: FastifyRequest,
  reply: FastifyReply,
  required: string[]
) => {
  const principal = requestRbacPrincipal(request);
  const allowed = principal !== null
    ? required.some((permission) => flatPrincipalPermission(principal, permission))
    : required.some((permission) => hasGrant(request.user?.permissions ?? [], permission));
  if (allowed) return true;
  apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions");
  return false;
};

export async function nestRoutes(app: FastifyInstance) {
  // List all nests (with template count)
  app.get(
    "/",
    { onRequest: [app.authenticate], schema: { summary: "List nests", description: "List nests with template counts.", tags: ["Nests"], response: { 200: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { type: "object", additionalProperties: true } } } } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!ensureAnyPermission(request, reply, ["template.read"])) return reply;

      const nests = await prisma.nest.findMany({
        orderBy: { name: "asc" },
        include: {
          _count: {
            select: { templates: true },
          },
        },
      });

      const data = nests.map((nest) => ({
        ...nest,
        templateCount: nest._count.templates,
      }));

      return reply.send({ success: true, data });
    }
  );

  // Get single nest (with templates)
  app.get(
    "/:nestId",
    { onRequest: [app.authenticate], schema: { summary: "Get a nest", description: "Get a nest and its templates.", tags: ["Nests"], params: { type: "object", required: ["nestId"], properties: { nestId: { type: "string" } } }, response: { 200: { type: "object", properties: { success: { type: "boolean" }, data: { type: "object", additionalProperties: true } } } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!ensureAnyPermission(request, reply, ["template.read"])) return reply;

      const { nestId } = request.params as { nestId: string };

      const nest = await prisma.nest.findUnique({
        where: { id: nestId },
        include: {
          templates: {
            orderBy: { name: "asc" },
          },
        },
      });

      if (!nest) {
        return apiError(reply, 404, ErrorCodes.NEST_NOT_FOUND, "Nest not found");
      }

      return reply.send(serialize({ success: true, data: nest }));
    }
  );

  // Create nest (admin only)
  app.post(
    "/",
    { onRequest: [app.authenticate], schema: { summary: "Create a nest", description: "Create a template nest.", tags: ["Nests"], body: {}, response: { 201: { type: "object", properties: { success: { type: "boolean" }, data: { type: "object", additionalProperties: true } } } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!ensureAnyPermission(request, reply, ["template.create"])) return reply;

      const { name, description, icon, author } = request.body as {
        name: string;
        description?: string;
        icon?: string;
        author?: string;
      };

      if (!name || !name.trim()) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Nest name is required");
      }

      const existing = await prisma.nest.findUnique({
        where: { name: name.trim() },
      });

      if (existing) {
        return apiError(reply, 409, ErrorCodes.NEST_NAME_TAKEN, "A nest with this name already exists");
      }

      const nest = await prisma.nest.create({
        data: {
          name: name.trim(),
          description: description?.trim() || null,
          icon: icon?.trim() || null,
          author: author?.trim() || null,
        },
      });

      reply.status(201).send({ success: true, data: nest });

      // Broadcast nest_created event
      const wsGatewayNestCreated = (app as any).wsGateway;
      if (wsGatewayNestCreated?.pushToAdminSubscribers) {
        wsGatewayNestCreated.pushToAdminSubscribers('nest_created', {
          type: 'nest_created',
          nestId: nest.id,
          nestName: nest.name,
          createdBy: request.user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // Update nest (admin only)
  app.put(
    "/:nestId",
    { onRequest: [app.authenticate], schema: { summary: "Update a nest", description: "Update a template nest.", tags: ["Nests"], params: { type: "object", required: ["nestId"], properties: { nestId: { type: "string" } } }, body: { type: "object", properties: { name: { type: "string" }, description: { type: "string" }, icon: { type: "string" }, author: { type: "string" } } }, response: { 200: { type: "object", properties: { success: { type: "boolean" }, data: { type: "object", additionalProperties: true } } } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!ensureAnyPermission(request, reply, ["template.update"])) return reply;

      const { nestId } = request.params as { nestId: string };
      const { name, description, icon, author } = request.body as {
        name?: string;
        description?: string;
        icon?: string;
        author?: string;
      };

      const nest = await prisma.nest.findUnique({
        where: { id: nestId },
      });

      if (!nest) {
        return apiError(reply, 404, ErrorCodes.NEST_NOT_FOUND, "Nest not found");
      }

      if (name !== undefined && name.trim()) {
        const existing = await prisma.nest.findFirst({
          where: { name: name.trim(), id: { not: nestId } },
        });
        if (existing) {
          return apiError(reply, 409, ErrorCodes.NEST_NAME_TAKEN, "A nest with this name already exists");
        }
      }

      const updateData: Record<string, unknown> = {};
      if (name !== undefined) updateData.name = name.trim();
      if (description !== undefined) updateData.description = description?.trim() || null;
      if (icon !== undefined) updateData.icon = icon?.trim() || null;
      if (author !== undefined) updateData.author = author?.trim() || null;

      const updated = await prisma.nest.update({
        where: { id: nestId },
        data: updateData,
      });

      reply.send({ success: true, data: updated });

      // Broadcast nest_updated event
      const wsGatewayNestUpdated = (app as any).wsGateway;
      if (wsGatewayNestUpdated?.pushToAdminSubscribers) {
        wsGatewayNestUpdated.pushToAdminSubscribers('nest_updated', {
          type: 'nest_updated',
          nestId,
          updatedBy: request.user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply;
    }
  );

  // Delete nest (admin only, sets templates' nestId to null)
  app.delete(
    "/:nestId",
    { onRequest: [app.authenticate], schema: { summary: "Delete a nest", description: "Delete a nest and detach its templates.", tags: ["Nests"], params: { type: "object", required: ["nestId"], properties: { nestId: { type: "string" } } }, response: { 200: { type: "object", properties: { success: { type: "boolean" } } } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!ensureAnyPermission(request, reply, ["template.delete"])) return reply;

      const { nestId } = request.params as { nestId: string };

      const nest = await prisma.nest.findUnique({
        where: { id: nestId },
        include: {
          _count: { select: { templates: true } },
        },
      });

      if (!nest) {
        return apiError(reply, 404, ErrorCodes.NEST_NOT_FOUND, "Nest not found");
      }

      // Disconnect templates before deleting (sets nestId to null)
      if (nest._count.templates > 0) {
        await prisma.serverTemplate.updateMany({
          where: { nestId },
          data: { nestId: null },
        });
      }

      await prisma.nest.delete({
        where: { id: nestId },
      });

      // Broadcast nest_deleted event
      const wsGatewayNestDeleted = (app as any).wsGateway;
      if (wsGatewayNestDeleted?.pushToAdminSubscribers) {
        wsGatewayNestDeleted.pushToAdminSubscribers('nest_deleted', {
          type: 'nest_deleted',
          nestId,
          nestName: nest.name,
          deletedBy: request.user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      return reply.send({ success: true });
    }
  );
}
