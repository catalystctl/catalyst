import { prisma } from "../../db.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { serialize } from "../../utils/serialize.js";
import { createAuditLog } from "../../middleware/audit.js";
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { hasGrant, getUserAccessibleNodes, getNodeAssignments, assignNode, removeNodeAssignment, invalidateNodeAccessCache } from "../../lib/permissions.js";
import { ensurePermission, hasNodeScope, assertCanAffectAssignmentTarget } from './shared.js';
import { flatPrincipalPermission } from "../../lib/rbac/principal.js";
import { requestRbacPrincipal } from "../../lib/rbac/request.js";
import { rbacGrantsOnly } from "../../lib/rbac/guards.js";
import {
	findGrantAssignmentForTarget,
	loadGrantAssignment,
	updateGrantAssignmentExpiry,
	isSerializationFailure,
	type GrantAssignmentRecord,
} from "../../lib/rbac/node-assignment-adapter.js";
import { flushRbacResolver, invalidateRbacResolver } from "../../lib/rbac/resolver.js";
import { broadcastCacheInvalidate } from "../../lib/cache-bus.js";
import { syncUserAdminRoleColumn } from "../../auth.js";
import {
	emitPermissionsUpdated,
	emitRoleMembersPermissionsUpdated,
	flushAllPermissionCaches,
	respondRbacGuard,
	revokeSftpForRoleMembers,
	revokeSftpForUser,
} from "../roles-shared.js";

export async function registerNodeAssignmentRoutes(app: FastifyInstance) {

	// Admin-tier predicates read the attached request Principal when present
	// (exact compiled admin set, intersected with the API-key ceiling); the
	// flat-array hasGrant path is the legacy/test fallback. The node.grant_access
	// gate itself is enforced by ensurePermission/hasNodeScope from ./shared.js,
	// which map the legacy 'node.assign' string to node.grant_access on the
	// principal path while keeping the flat-array fallback backward-compatible.
	const isWriteAdmin = (request: FastifyRequest): boolean => {
		const principal = requestRbacPrincipal(request);
		if (principal !== null) return flatPrincipalPermission(principal, "admin.write");
		return hasGrant((request.user as { permissions?: string[] } | undefined)?.permissions ?? [], "admin.write");
	};
	const isReadAdmin = (request: FastifyRequest): boolean => {
		const principal = requestRbacPrincipal(request);
		if (principal !== null) return flatPrincipalPermission(principal, "admin.read");
		return hasGrant((request.user as { permissions?: string[] } | undefined)?.permissions ?? [], "admin.read");
	};

	// Grants-mode assignment mutations write NodeAssignment rows. Flush the RBAC and
	// legacy permission caches, keep the derived admin column aligned, notify
	// connected clients, and end affected SFTP sessions.
	const notifyGrantAssignmentChange = async (
		targetType: "user" | "role",
		targetId: string,
	): Promise<void> => {
		flushAllPermissionCaches();
		invalidateNodeAccessCache();
		if (targetType === "user") {
			invalidateRbacResolver(targetId);
			await syncUserAdminRoleColumn(targetId).catch(() => {});
			emitPermissionsUpdated(app, targetId);
			await revokeSftpForUser(targetId);
		} else {
			flushRbacResolver();
			await emitRoleMembersPermissionsUpdated(app, targetId);
			await revokeSftpForRoleMembers(targetId);
		}
	};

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
			const grantsMode = await rbacGrantsOnly(prisma);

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
				// Personal Direct access roles are rejected by every assignment
				// path (contract §6); they are managed through the user access
				// endpoint, never assigned to nodes directly.
				if (role.personalForUserId !== null) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Personal Direct access roles cannot be assigned to nodes");
				}
			}

			// Hierarchy: admin-tier targets are '*'-only (audit TARGET-§2.7).
			// Same guard as the wildcard route — a non-superuser editor must not
			// write grants onto a protected / administrator-level target.
			if (!(await assertCanAffectAssignmentTarget(request, targetType, targetId, reply))) {
				return reply;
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
			const existingAssignment = grantsMode
				? await findGrantAssignmentForTarget(prisma, { nodeId, targetType, targetId })
				: await prisma.nodeAssignment.findFirst({
						where: {
						grantsMode: false,
							nodeId,
							...(targetType === "user"
								? { userId: targetId }
								: { roleId: targetId }),
						},
					});

			if (existingAssignment) {
				if (grantsMode) {
					return apiError(reply, 409, ErrorCodes.NODE_ASSIGNMENT_EXISTS, "Assignment already exists", {
						extra: { existingAssignmentId: existingAssignment.id },
					});
				}
				return reply.status(409).send({
					error: "Assignment already exists",
					code: ErrorCodes.NODE_ASSIGNMENT_EXISTS,
					existingAssignmentId: existingAssignment.id,
				});
			}

			// Create the assignment
			let assignment: Awaited<ReturnType<typeof assignNode>>;
			try {
				assignment = await assignNode(
					prisma,
					nodeId,
					targetType,
					targetId,
					request.user.userId,
					expirationDate,
					(request.user as { apiKeyId?: string | null }).apiKeyId ?? null,
				);
			} catch (error) {
				if (respondRbacGuard(reply, error)) return reply;
				// The adapter retried a Serializable isolation failure (P2034)
				// once already; a persistent one is a conflict, not a 500.
				if (isSerializationFailure(error)) {
					return apiError(reply, 409, ErrorCodes.CONFLICT, "Concurrent assignment change conflict; please retry");
				}
				throw error;
			}
			if (grantsMode) await notifyGrantAssignmentChange(targetType, targetId);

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
			const grantsMode = await rbacGrantsOnly(prisma);

			const { nodeId, assignmentId } = request.params as {
				nodeId: string;
				assignmentId: string;
			};

			// Verify assignment exists and belongs to this node
			const assignment = grantsMode
				? await loadGrantAssignment(prisma, assignmentId)
				: await prisma.nodeAssignment.findUnique({
					where: { grantsMode: false, id: assignmentId },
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
			try {
				await removeNodeAssignment(
					prisma,
					assignmentId,
					request.user.userId,
					(request.user as { apiKeyId?: string | null }).apiKeyId ?? null,
				);
			} catch (error) {
				if (respondRbacGuard(reply, error)) return reply;
				if (isSerializationFailure(error)) {
					return apiError(reply, 409, ErrorCodes.CONFLICT, "Concurrent assignment change conflict; please retry");
				}
				throw error;
			}
			if (grantsMode) {
				await notifyGrantAssignmentChange(
					assignment.userId ? "user" : "role",
					assignment.userId ?? assignment.roleId ?? "",
				);
			}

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
			const grantsMode = await rbacGrantsOnly(prisma);

			const { nodeId, assignmentId } = request.params as {
				nodeId: string;
				assignmentId: string;
			};
			const body = (request.body ?? {}) as { expiresAt?: string | null };

			const assignment = grantsMode
				? await loadGrantAssignment(prisma, assignmentId)
				: await prisma.nodeAssignment.findUnique({
					where: { grantsMode: false, id: assignmentId },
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

			let updated: Awaited<ReturnType<typeof prisma.nodeAssignment.update>> | GrantAssignmentRecord;
			if (grantsMode) {
				try {
					const result = await updateGrantAssignmentExpiry(prisma, {
						assignmentId,
						nodeId,
						expiresAt: expirationDate,
						editorUserId: request.user.userId,
						apiKeyId: (request.user as { apiKeyId?: string | null }).apiKeyId ?? null,
					});
					if (result.status === "not_found") {
						return apiError(reply, 404, ErrorCodes.NODE_ASSIGNMENT_NOT_FOUND, "Assignment not found");
					}
					if (result.status === "node_mismatch") {
						return apiError(reply, 404, ErrorCodes.NODE_ASSIGNMENT_NOT_FOUND, "Assignment not found for this node");
					}
					updated = result.assignment;
				} catch (error) {
					if (respondRbacGuard(reply, error)) return reply;
					if (isSerializationFailure(error)) {
						return apiError(reply, 409, ErrorCodes.CONFLICT, "Concurrent assignment change conflict; please retry");
					}
					throw error;
				}
				await notifyGrantAssignmentChange(
					updated.userId ? "user" : "role",
					updated.userId ?? updated.roleId ?? "",
				);
			} else {
				updated = await prisma.nodeAssignment.update({
					where: { id: assignmentId },
					data: { expiresAt: expirationDate },
				});
				// Node access is cached 30s — flush the affected principal now.
				if (updated.userId) {
					invalidateNodeAccessCache(updated.userId);
					invalidateRbacResolver(updated.userId);
				} else {
					invalidateNodeAccessCache();
					flushRbacResolver();
				}
				try {
					broadcastCacheInvalidate("server-access", { flushAll: true });
				} catch {
					/* cache bus is best-effort */
				}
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

			// The read-everything admin tier reads every node; others see their
			// assignments only (decided on the request Principal when attached).
			const isAdminReader = isReadAdmin(request);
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
			const grantsMode = await rbacGrantsOnly(prisma);

			const { targetType, targetId, expiresAt } = request.body as {
				targetType: "user" | "role";
				targetId: string;
				expiresAt?: string; // ISO date string
			};

			// Validate the target shape first so a missing/invalid value never
			// reaches the hierarchy guard's database lookups (400, not 500).
			if (targetType !== "user" && targetType !== "role") {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "targetType must be 'user' or 'role'");
			}
			if (!targetId) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "targetId is required");
			}

			// SECURITY: a wildcard grant spans every node — require write-admin
			// or the caller's own wildcard reach, never a bare node.assign.
			if (!isWriteAdmin(request)) {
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
				// Personal Direct access roles are rejected by every assignment
				// path (contract §6); they are managed through the user access
				// endpoint, never assigned to nodes directly.
				if (role.personalForUserId !== null) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Personal Direct access roles cannot be assigned to nodes");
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
			const existingWildcard = grantsMode
				? await findGrantAssignmentForTarget(prisma, { nodeId: null, targetType, targetId })
				: await prisma.nodeAssignment.findFirst({
						where: {
						grantsMode: false,
							nodeId: null,
							...(targetType === "user"
								? { userId: targetId }
								: { roleId: targetId }),
						},
					});

			if (existingWildcard) {
				if (grantsMode) {
					return apiError(reply, 409, ErrorCodes.NODE_ASSIGNMENT_EXISTS, "Wildcard assignment already exists", {
						extra: { existingAssignmentId: existingWildcard.id },
					});
				}
				return reply.status(409).send({
					error: "Wildcard assignment already exists",
					code: ErrorCodes.NODE_ASSIGNMENT_EXISTS,
					existingAssignmentId: existingWildcard.id,
				});
			}

			// Create the wildcard assignment (nodeId = null means all nodes)
			let assignment: Awaited<ReturnType<typeof assignNode>>;
			try {
				assignment = await assignNode(
					prisma,
					null, // null = wildcard (all nodes)
					targetType,
					targetId,
					request.user.userId,
					expirationDate,
					(request.user as { apiKeyId?: string | null }).apiKeyId ?? null,
				);
			} catch (error) {
				if (respondRbacGuard(reply, error)) return reply;
				// The adapter retried a Serializable isolation failure (P2034)
				// once already; a persistent one is a conflict, not a 500.
				if (isSerializationFailure(error)) {
					return apiError(reply, 409, ErrorCodes.CONFLICT, "Concurrent assignment change conflict; please retry");
				}
				throw error;
			}
			if (grantsMode) await notifyGrantAssignmentChange(targetType, targetId);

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
			const grantsMode = await rbacGrantsOnly(prisma);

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
			if (!isWriteAdmin(request)) {
				const reach = await getUserAccessibleNodes(prisma, request.user.userId);
				if (!reach.hasWildcard) {
					return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Wildcard node reach required");
				}
			}
			if (!(await assertCanAffectAssignmentTarget(request, targetType, targetId, reply))) {
				return reply;
			}

			// Find the wildcard assignment. In grants mode a pre-switch
			// grantsMode:false row is still deletable (it grants nothing and
			// otherwise lingers). Expired rows are included too: they grant
			// nothing, so deleting them needs no coverage of their stale
			// recorded pairing (enforced in removeGrantAssignment).
			const wildcardAssignment = grantsMode
				? await findGrantAssignmentForTarget(prisma, { nodeId: null, targetType, targetId }, { includeLegacy: true, includeExpired: true })
				: await prisma.nodeAssignment.findFirst({
						where: {
						grantsMode: false,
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
			try {
				await removeNodeAssignment(
					prisma,
					wildcardAssignment.id,
					request.user.userId,
					(request.user as { apiKeyId?: string | null }).apiKeyId ?? null,
				);
			} catch (error) {
				if (respondRbacGuard(reply, error)) return reply;
				if (isSerializationFailure(error)) {
					return apiError(reply, 409, ErrorCodes.CONFLICT, "Concurrent assignment change conflict; please retry");
				}
				throw error;
			}
			if (grantsMode) await notifyGrantAssignmentChange(targetType, targetId);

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
