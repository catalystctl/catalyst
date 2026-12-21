import { prisma } from "../db.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { hasGrant } from "../lib/permissions.js";
import { serialize } from "../utils/serialize.js";
import { apiError } from "../lib/http-error.js";
import { ErrorCodes } from "../shared-types.js";
import { flatPrincipalPermission } from "../lib/rbac/principal.js";
import { requestRbacPrincipal } from "../lib/rbac/request.js";

// Catalog permission via the request Principal when one is attached (exact
// canonical match, intersected with the API-key ceiling, so targeted grants
// work); the flat-array hasGrant path is the legacy/test fallback and still
// admits '*' and admin.write for any concrete permission, so admin.read alone
// never mutates.
const ensureAnyPermission = (
	request: FastifyRequest,
	reply: FastifyReply,
	required: string[],
) => {
	const principal = requestRbacPrincipal(request);
	const allowed = principal !== null
		? required.some((permission) => flatPrincipalPermission(principal, permission))
		: required.some((permission) => hasGrant(request.user?.permissions ?? [], permission));
	if (allowed) return true;
	apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions");
	return false;
};

export async function locationRoutes(app: FastifyInstance) {
	// List all locations (with node count)
	app.get(
		"/",
		{ onRequest: [app.authenticate], schema: { summary: "List locations", description: "List locations with node counts.", tags: ["Locations"], response: { 200: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { type: "object", additionalProperties: true } } } } } } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensureAnyPermission(request, reply, ["location.read"])) return reply;

			const locations = await prisma.location.findMany({
				orderBy: { name: "asc" },
				include: {
					_count: {
						select: { nodes: true },
					},
				},
			});

			const data = locations.map((location) => ({
				...location,
				nodeCount: location._count.nodes,
			}));

			return reply.send({ success: true, data });
		},
	);

	// Get single location (with nodes)
	app.get(
		"/:locationId",
		{ onRequest: [app.authenticate], schema: { summary: "Get a location", description: "Get a location and its nodes.", tags: ["Locations"], params: { type: "object", required: ["locationId"], properties: { locationId: { type: "string" } } }, response: { 200: { type: "object", properties: { success: { type: "boolean" }, data: { type: "object", additionalProperties: true } } } } } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			// location.read is the catalog read; admin bits pass via hasGrant.
			// Node secrets stay node.read-gated (the nodes routes omit them).
			if (!ensureAnyPermission(request, reply, ["location.read"])) return reply;

			const { locationId } = request.params as { locationId: string };

			const location = await prisma.location.findUnique({
				where: { id: locationId },
				include: {
					nodes: {
						orderBy: { name: "asc" },
						omit: { secret: true },
					},
				},
			});

			if (!location) {
				return apiError(reply, 404, ErrorCodes.LOCATION_NOT_FOUND, "Location not found");
			}

			return reply.send(serialize({ success: true, data: location }));
		},
	);

	// Create location (admin only)
	app.post(
		"/",
		{ onRequest: [app.authenticate], schema: { summary: "Create a location", description: "Create a location.", tags: ["Locations"], body: {}, response: { 201: { type: "object", properties: { success: { type: "boolean" }, data: { type: "object", additionalProperties: true } } } } } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensureAnyPermission(request, reply, ["location.create"]))
				return reply;

			const { name, description } = request.body as {
				name: string;
				description?: string;
			};

			if (!name || !name.trim()) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Location name is required");
			}

			const existing = await prisma.location.findUnique({
				where: { name: name.trim() },
			});

			if (existing) {
				return apiError(reply, 409, ErrorCodes.LOCATION_NAME_TAKEN, "A location with this name already exists");
			}

			const location = await prisma.location.create({
				data: {
					name: name.trim(),
					description: description?.trim() || null,
				},
			});

			reply.status(201).send({ success: true, data: location });

			// Broadcast location_created event
			const wsGatewayLocationCreated = (app as any).wsGateway;
			if (wsGatewayLocationCreated?.pushToAdminSubscribers) {
				wsGatewayLocationCreated.pushToAdminSubscribers('location_created', {
					type: 'location_created',
					locationId: location.id,
					locationName: location.name,
					createdBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Update location (admin only)
	app.put(
		"/:locationId",
		{ onRequest: [app.authenticate], schema: { summary: "Update a location", description: "Update a location.", tags: ["Locations"], params: { type: "object", required: ["locationId"], properties: { locationId: { type: "string" } } }, body: { type: "object", properties: { name: { type: "string" }, description: { type: "string" } } }, response: { 200: { type: "object", properties: { success: { type: "boolean" }, data: { type: "object", additionalProperties: true } } } } } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensureAnyPermission(request, reply, ["location.update"]))
				return reply;

			const { locationId } = request.params as { locationId: string };
			const { name, description } = request.body as {
				name?: string;
				description?: string;
			};

			const location = await prisma.location.findUnique({
				where: { id: locationId },
			});

			if (!location) {
				return apiError(reply, 404, ErrorCodes.LOCATION_NOT_FOUND, "Location not found");
			}

			if (name !== undefined && name.trim()) {
				const existing = await prisma.location.findFirst({
					where: { name: name.trim(), id: { not: locationId } },
				});
				if (existing) {
					return apiError(reply, 409, ErrorCodes.LOCATION_NAME_TAKEN, "A location with this name already exists");
				}
			}

			const updateData: Record<string, unknown> = {};
			if (name !== undefined) updateData.name = name.trim();
			if (description !== undefined)
				updateData.description = description?.trim() || null;

			const updated = await prisma.location.update({
				where: { id: locationId },
				data: updateData,
			});

			reply.send({ success: true, data: updated });

			// Broadcast location_updated event
			const wsGatewayLocationUpdated = (app as any).wsGateway;
			if (wsGatewayLocationUpdated?.pushToAdminSubscribers) {
				wsGatewayLocationUpdated.pushToAdminSubscribers('location_updated', {
					type: 'location_updated',
					locationId,
					updatedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Delete location (admin only)
	app.delete(
		"/:locationId",
		{ onRequest: [app.authenticate], schema: { summary: "Delete a location", description: "Delete a location.", tags: ["Locations"], params: { type: "object", required: ["locationId"], properties: { locationId: { type: "string" } } }, response: { 200: { type: "object", properties: { success: { type: "boolean" } } } } } },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensureAnyPermission(request, reply, ["location.delete"]))
				return reply;

			const { locationId } = request.params as { locationId: string };

			const location = await prisma.location.findUnique({
				where: { id: locationId },
				include: {
					_count: { select: { nodes: true } },
				},
			});

			if (!location) {
				return apiError(reply, 404, ErrorCodes.LOCATION_NOT_FOUND, "Location not found");
			}

			if (location._count.nodes > 0) {
				return apiError(
					reply,
					409,
					ErrorCodes.LOCATION_IN_USE,
					"Cannot delete location with existing nodes. Reassign or delete all nodes in this location first.",
				);
			}

			await prisma.location.delete({
				where: { id: locationId },
			});

			// Broadcast location_deleted event
			const wsGatewayLocationDeleted = (app as any).wsGateway;
			if (wsGatewayLocationDeleted?.pushToAdminSubscribers) {
				wsGatewayLocationDeleted.pushToAdminSubscribers('location_deleted', {
					type: 'location_deleted',
					locationId,
					locationName: location.name,
					deletedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply.send({ success: true });
		},
	);
}
