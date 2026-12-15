import { prisma } from "../../db.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { serialize } from "../../utils/serialize.js";
import { createAuditLog } from "../../middleware/audit.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { hasGrant, getUserAccessibleNodes, getNodeAssignments, assignNode, removeNodeAssignment, invalidateNodeAccessCache } from "../../lib/permissions.js";
import { ensurePermission, hasNodeScope, assertCanAffectAssignmentTarget } from './shared.js';

export async function registerNodeAssignmentRoutes(app: FastifyInstance) {

	// ============================================================================
	// NODE ASSIGNMENT ROUTES
	// ============================================================================

	// Get all assignments for a node
	app.get(
		"/:nodeId/assignments",
		{ schema: { summary: "List assignments", description: "List assignments.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, ["node.read", "node.assign"])) return reply;

			const { nodeId } = request.params as { nodeId: string };

			// Read route: node.read holders (and admin bits) may view
			// assignments; plain node.assign alone still requires node access.
			if (!(await hasNodeScope(request, nodeId, "read"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			// Verify node exists
			const node = await prisma.node.findUnique({
				where: { id: nodeId },
			});

			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			const assignments = await getNodeAssignments(prisma, nodeId);
			return reply.send(serialize({ success: true, data: assignments }));
		},
	);

	// Assign node to user or role
	app.post(
		"/:nodeId/assign",
		{ schema: { summary: "Assign a resource", description: "Assign a resource.", tags: ["Nodes"], params: { type: "object", required: ['nodeId'], properties: { nodeId: { type: "string" } } }, response: { 201: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.assign")) return reply;

			const { nodeId } = request.params as { nodeId: string };
			const { targetType, targetId, expiresAt } = request.body as {
				targetType: "user" | "role";
				targetId: string;
				expiresAt?: string; // ISO date string
			};

			// Verify node exists
			const node = await prisma.node.findUnique({
				where: { id: nodeId },
			});

			if (!node) {
				return apiError(reply, 404, ErrorCodes.NODE_NOT_FOUND, "Node not found");
			}

			// The assigner must have access to that node — node.assign alone
			// must not assign nodes the caller cannot access.
			if (!(await hasNodeScope(request, nodeId, "write"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}

			// Validate targetType
			if (targetType !== "user" && targetType !== "role") {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "targetType must be 'user' or 'role'");
			}

			if (!targetId) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "targetId is required");
			}

			// Verify target exists
			if (targetType === "user") {
				const user = await prisma.user.findUnique({
					where: { id: targetId },
				});
				if (!user) {
					return apiError(reply, 404, ErrorCodes.USER_NOT_FOUND, "User not found");
				}
			} else {
				const role = await prisma.role.findUnique({
					where: { id: targetId },
				});
				if (!role) {
					return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, "Role not found");
				}
			}

			// Parse expiration date if provided
			let expirationDate: Date | undefined;
			if (expiresAt) {
				expirationDate = new Date(expiresAt);
				if (isNaN(expirationDate.getTime())) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid expiresAt date");
				}
				if (expirationDate <= new Date()) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "expiresAt must be in the future");
				}
			}

			// Check if assignment already exists
			const existingAssignment = await prisma.nodeAssignment.findFirst({
				where: {
					nodeId,
					...(targetType === "user"
						? { userId: targetId }
						: { roleId: targetId }),
				},
			});

			if (existingAssignment) {
				return reply.status(409).send({
					error: "Assignment already exists",
					code: ErrorCodes.NODE_ASSIGNMENT_EXISTS,
					existingAssignmentId: existingAssignment.id,
				});
			}

			// Create the assignment
			const assignment = await assignNode(
				prisma,
				nodeId,
				targetType,
				targetId,
				request.user.userId,
				expirationDate,
			);

			// Log the action
			await createAuditLog(request.user.userId, {
				action: `node.assign.${targetType}`,
				resource: "node",
				resourceId: nodeId,
				request,
				details: {
					nodeName: node?.name,
					targetType,
					targetId,
					assignmentId: assignment.id,
					expiresAt: expirationDate?.toISOString(),
				},
			});

			reply.status(201).send(serialize({ success: true, data: assignment }));

			// Broadcast node_assigned event
			const wsGatewayNodeAssigned = app.wsGateway;
			if (wsGatewayNodeAssigned?.pushToAdminSubscribers) {
				wsGatewayNodeAssigned.pushToAdminSubscribers('node_assigned', {
					type: 'node_assigned',
					nodeId,
					targetType,
					targetId,
					assignmentId: assignment.id,
					assignedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Remove a node assignment
	app.delete(
		"/:nodeId/assignments/:assignmentId",
		{ schema: { summary: "List assignments", description: "List assignments.", tags: ["Nodes"], params: { type: "object", required: ['nodeId', 'assignmentId'], properties: { nodeId: { type: "string" }, assignmentId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.assign")) return reply;

			const { nodeId, assignmentId } = request.params as {
				nodeId: string;
				assignmentId: string;
			};

			// Verify assignment exists and belongs to this node
			const assignment = await prisma.nodeAssignment.findUnique({
				where: { id: assignmentId },
			});

			if (!assignment) {
				return apiError(reply, 404, ErrorCodes.NODE_ASSIGNMENT_NOT_FOUND, "Assignment not found");
			}

			if (assignment.nodeId !== nodeId) {
				return apiError(reply, 404, ErrorCodes.NODE_ASSIGNMENT_NOT_FOUND, "Assignment not found for this node");
			}

			// Scope: mirror POST /assign — node.assign alone must not remove
			// assignments on nodes the caller cannot access.
			if (!(await hasNodeScope(request, nodeId, "write"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}
			// Hierarchy: admin-tier targets are '*'-only (audit TARGET-§2.7).
			if (
				!(await assertCanAffectAssignmentTarget(
					request,
					assignment.userId ? "user" : "role",
					assignment.userId ?? assignment.roleId ?? "",
					reply,
				))
			) {
				return reply;
			}

			// Delete the assignment
			await removeNodeAssignment(prisma, assignmentId);

			// Log the action
			await createAuditLog(request.user.userId, {
				action: "node.unassign",
				resource: "node",
				resourceId: nodeId,
				request,
				details: {
					assignmentId,
					wasUserAssignment: !!assignment.userId,
					wasRoleAssignment: !!assignment.roleId,
					userId: assignment.userId ?? undefined,
					roleId: assignment.roleId ?? undefined,
				},
			});

			reply.send({ success: true });

			// Broadcast node_unassigned event
			const wsGatewayNodeUnassigned = app.wsGateway;
			if (wsGatewayNodeUnassigned?.pushToAdminSubscribers) {
				wsGatewayNodeUnassigned.pushToAdminSubscribers('node_unassigned', {
					type: 'node_unassigned',
					nodeId,
					targetType: assignment.userId ? 'user' : 'role',
					targetId: assignment.userId || assignment.roleId || '',
					assignmentId,
					removedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Update a node assignment's expiry in place
	//
	// Expiry used to be "changed" by deleting the assignment and re-creating it,
	// which lost `assignedAt`/`assignedBy` and raced with concurrent readers.
	// This route edits the single row: `expiresAt: null` clears the expiry.
	app.patch(
		"/:nodeId/assignments/:assignmentId",
		{
			schema: {
				summary: "Update assignment expiry",
				description: "Set or clear the expiry of an existing node assignment.",
				tags: ["Nodes"],
				params: { type: "object", required: ["nodeId", "assignmentId"], properties: { nodeId: { type: "string" }, assignmentId: { type: "string" } } },
				body: { type: "object", properties: { expiresAt: { type: ["string", "null"] } } },
				response: { 200: { type: "object", additionalProperties: true } },
			},
			onRequest: [app.authenticate],
		},
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.assign")) return reply;

			const { nodeId, assignmentId } = request.params as {
				nodeId: string;
				assignmentId: string;
			};
			const body = (request.body ?? {}) as { expiresAt?: string | null };

			const assignment = await prisma.nodeAssignment.findUnique({
				where: { id: assignmentId },
			});

			if (!assignment) {
				return apiError(reply, 404, ErrorCodes.NODE_ASSIGNMENT_NOT_FOUND, "Assignment not found");
			}

			if (assignment.nodeId !== nodeId) {
				return apiError(reply, 404, ErrorCodes.NODE_ASSIGNMENT_NOT_FOUND, "Assignment not found for this node");
			}

			// Scope: mirror POST /assign and DELETE — node.assign alone must not
			// edit assignments on nodes the caller cannot access.
			if (!(await hasNodeScope(request, nodeId, "write"))) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "You don't have access to this node");
			}
			// Hierarchy: admin-tier targets are '*'-only (audit TARGET-§2.7).
			if (
				!(await assertCanAffectAssignmentTarget(
					request,
					assignment.userId ? "user" : "role",
					assignment.userId ?? assignment.roleId ?? "",
					reply,
				))
			) {
				return reply;
			}

			// null (or an omitted field) clears the expiry.
			let expirationDate: Date | null = null;
			if (body.expiresAt !== null && body.expiresAt !== undefined) {
				const parsed = new Date(body.expiresAt);
				if (Number.isNaN(parsed.getTime())) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid expiresAt date");
				}
				if (parsed <= new Date()) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "expiresAt must be in the future");
				}
				expirationDate = parsed;
			}

			const updated = await prisma.nodeAssignment.update({
				where: { id: assignmentId },
				data: { expiresAt: expirationDate },
			});

			// Node access is cached 30s — flush the affected principal now.
			if (updated.userId) {
				invalidateNodeAccessCache(updated.userId);
			} else {
				invalidateNodeAccessCache();
			}

			await createAuditLog(request.user.userId, {
				action: "node.assign.expiry",
				resource: "node",
				resourceId: nodeId,
				request,
				details: {
					assignmentId,
					previousExpiresAt: assignment.expiresAt?.toISOString() ?? null,
					expiresAt: expirationDate?.toISOString() ?? null,
					userId: assignment.userId ?? undefined,
					roleId: assignment.roleId ?? undefined,
				},
			});

			reply.send(serialize({ success: true, data: updated }));

			// Same admin event the assign/unassign routes emit: the FE handler
			// invalidates node + assignment queries from it.
			const wsGatewayNodeExpiry = app.wsGateway;
			if (wsGatewayNodeExpiry?.pushToAdminSubscribers) {
				wsGatewayNodeExpiry.pushToAdminSubscribers('node_assigned', {
					type: 'node_assigned',
					nodeId,
					targetType: updated.userId ? 'user' : 'role',
					targetId: updated.userId || updated.roleId || '',
					assignmentId,
					expiresAt: expirationDate?.toISOString() ?? null,
					updatedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Get nodes accessible to current user
	// This endpoint is used by the frontend to populate node selection dropdowns
	app.get(
		"/accessible",
		{ schema: { summary: "List accessible nodes", description: "List accessible nodes.", tags: ["Nodes"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const userId = request.user.userId;

			// Check if user has node.read permission
			if (!ensurePermission(request, reply, "node.read")) return reply;

			// admin.read+ reads every node; others see their assignments only.
			const isAdminReader = hasGrant(
				request.user?.permissions ?? [],
				"admin.read",
			);
			const accessibleResult = isAdminReader
				? null
				: await getUserAccessibleNodes(prisma, userId);

			// Fetch node details
			const nodes = await prisma.node.findMany({
				where: accessibleResult
					? { id: { in: accessibleResult.nodeIds } }
					: undefined,
				omit: { secret: true },
				include: {
					location: {
						select: {
							id: true,
							name: true,
						},
					},
					_count: {
						select: { servers: true },
					},
				},
				orderBy: { name: "asc" },
			});

			return reply.send(
				serialize({
					success: true,
					data: nodes,
					hasWildcard: accessibleResult ? accessibleResult.hasWildcard : true,
				}),
			);
		},
	);

	// ============================================================================
	// WILDCARD ASSIGNMENT ROUTE
	// ============================================================================

	// Assign all nodes (wildcard) to user or role
	app.post(
		"/assign-wildcard",
		{ schema: { summary: "Assign wildcard access", description: "Assign wildcard access.", tags: ["Nodes"], response: { 201: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.assign")) return reply;

			const { targetType, targetId, expiresAt } = request.body as {
				targetType: "user" | "role";
				targetId: string;
				expiresAt?: string; // ISO date string
			};

			// SECURITY: a wildcard grant spans every node — require write-admin
			// or the caller's own wildcard reach, never a bare node.assign.
			const wildcardActorPerms: string[] = request.user?.permissions ?? [];
			if (!hasGrant(wildcardActorPerms, "admin.write")) {
				const reach = await getUserAccessibleNodes(prisma, request.user.userId);
				if (!reach.hasWildcard) {
					return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Wildcard node reach required");
				}
			}
			// Self-target: granting yourself all-node access is the escalation.
			if (targetType === "user" && targetId === request.user.userId) {
				return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Cannot assign wildcard access to yourself");
			}
			// Hierarchy: admin-tier targets are '*'-only.
			if (!(await assertCanAffectAssignmentTarget(request, targetType, targetId, reply))) {
				return reply;
			}

			// Validate targetType
			if (targetType !== "user" && targetType !== "role") {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "targetType must be 'user' or 'role'");
			}

			if (!targetId) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "targetId is required");
			}

			// Verify target exists
			if (targetType === "user") {
				const user = await prisma.user.findUnique({
					where: { id: targetId },
				});
				if (!user) {
					return apiError(reply, 404, ErrorCodes.USER_NOT_FOUND, "User not found");
				}
			} else {
				const role = await prisma.role.findUnique({
					where: { id: targetId },
				});
				if (!role) {
					return apiError(reply, 404, ErrorCodes.ROLE_NOT_FOUND, "Role not found");
				}
			}

			// Parse expiration date if provided
			let expirationDate: Date | undefined;
			if (expiresAt) {
				expirationDate = new Date(expiresAt);
				if (isNaN(expirationDate.getTime())) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid expiresAt date");
				}
				if (expirationDate <= new Date()) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "expiresAt must be in the future");
				}
			}

			// Check if wildcard assignment already exists
			const existingWildcard = await prisma.nodeAssignment.findFirst({
				where: {
					nodeId: null,
					...(targetType === "user"
						? { userId: targetId }
						: { roleId: targetId }),
				},
			});

			if (existingWildcard) {
				return reply.status(409).send({
					error: "Wildcard assignment already exists",
					code: ErrorCodes.NODE_ASSIGNMENT_EXISTS,
					existingAssignmentId: existingWildcard.id,
				});
			}

			// Create the wildcard assignment (nodeId = null means all nodes)
			const assignment = await assignNode(
				prisma,
				null, // null = wildcard (all nodes)
				targetType,
				targetId,
				request.user.userId,
				expirationDate,
			);

			// Log the action
			await createAuditLog(request.user.userId, {
				action: `node.assign_wildcard.${targetType}`,
				resource: "node",
				resourceId: "*", // Wildcard indicator
				request,
				details: {
					targetType,
					targetId,
					assignmentId: assignment.id,
					expiresAt: expirationDate?.toISOString(),
					wildcard: true,
				},
			});

			reply.status(201).send(serialize({ success: true, data: assignment }));

			// Broadcast wildcard_assigned event
			const wsGatewayWildcardAssigned = app.wsGateway;
			if (wsGatewayWildcardAssigned?.pushToAdminSubscribers) {
				wsGatewayWildcardAssigned.pushToAdminSubscribers('wildcard_assigned', {
					type: 'wildcard_assigned',
					targetType,
					targetId,
					assignmentId: assignment.id,
					assignedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Remove wildcard assignment from user or role
	app.delete(
		"/assign-wildcard/:targetType/:targetId",
		{ schema: { summary: "Assign wildcard access", description: "Assign wildcard access.", tags: ["Nodes"], params: { type: "object", required: ['targetType', 'targetId'], properties: { targetType: { type: "string" }, targetId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			if (!ensurePermission(request, reply, "node.assign")) return reply;

			const { targetType, targetId } = request.params as {
				targetType: "user" | "role";
				targetId: string;
			};

			// Validate targetType
			if (targetType !== "user" && targetType !== "role") {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "targetType must be 'user' or 'role'");
			}

			// SECURITY: wildcard grants span every node — write-admin or own
			// wildcard reach, never a bare node.assign; admin-tier targets
			// are '*'-only (self-removal stays allowed: it is self-demotion).
			const wildcardActorPerms: string[] = request.user?.permissions ?? [];
			if (!hasGrant(wildcardActorPerms, "admin.write")) {
				const reach = await getUserAccessibleNodes(prisma, request.user.userId);
				if (!reach.hasWildcard) {
					return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Wildcard node reach required");
				}
			}
			if (!(await assertCanAffectAssignmentTarget(request, targetType, targetId, reply))) {
				return reply;
			}

			// Find the wildcard assignment
			const wildcardAssignment = await prisma.nodeAssignment.findFirst({
				where: {
					nodeId: null,
					...(targetType === "user"
						? { userId: targetId }
						: { roleId: targetId }),
				},
			});

			if (!wildcardAssignment) {
				return apiError(reply, 404, ErrorCodes.NODE_ASSIGNMENT_NOT_FOUND, "Wildcard assignment not found");
			}

			// Delete the wildcard assignment
			await removeNodeAssignment(prisma, wildcardAssignment.id);

			// Log the action
			await createAuditLog(request.user.userId, {
				action: "node.unassign_wildcard",
				resource: "node",
				resourceId: "*",
				request,
				details: {
					targetType,
					targetId,
					assignmentId: wildcardAssignment.id,
					wildcard: true,
				},
			});

			reply.send({ success: true });

			// Broadcast wildcard_removed event
			const wsGatewayWildcardRemoved = app.wsGateway;
			if (wsGatewayWildcardRemoved?.pushToAdminSubscribers) {
				wsGatewayWildcardRemoved.pushToAdminSubscribers('wildcard_removed', {
					type: 'wildcard_removed',
					targetType,
					targetId,
					assignmentId: wildcardAssignment.id,
					removedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);
}
