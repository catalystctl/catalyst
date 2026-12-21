import { prisma } from "../db.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { hasGrant } from "../lib/permissions.js";
import { flatPrincipalPermission } from "../lib/rbac/principal.js";
import { requestRbacPrincipal } from "../lib/rbac/request.js";
import { serialize } from "../utils/serialize.js";
import {
	fetchRepositoryText,
	listRepositoryFiles,
	parseGithubOwnerRepo,
} from "../lib/github-repo.js";
import { normalizeOverview } from "../lib/template-overview.js";
import { withExplicitRuntimePolicy } from "../lib/runtime-policy-defaults.js";
import {
	importDefaultEggEntries,
	importEggEntries,
	summarizeImport,
} from "../lib/template-import.js";
import type { TemplateImportOutcome } from "../lib/template-import.js";
import {
	CATALYST_TEMPLATES_REPO,
	DEFAULT_EGGS_REPO,
	DEFAULTS_MANIFEST_PATH,
	isEggPath,
	parseDefaultsManifest,
	reposFor,
	resolveDefaultEntries,
} from "../lib/template-defaults.js";
import { importPterodactylEggSafe } from "../utils/egg-import.js";
import type { ImportError } from "../utils/egg-import.js";
import { SimpleCache } from "../lib/cache.js";
import { registerCacheStats } from "../lib/cache.js";
import { publishCacheInvalidate, subscribeCacheInvalidations } from "../lib/event-bus.js";
import { apiError } from "../lib/http-error.js";
import { buildPaginationMeta } from "../lib/pagination.js";
import { ErrorCodes } from "../shared-types.js";

// Hot-path cache for GET /api/templates — 261 templates with large JSON blobs.
// 10s TTL gives ~90% hit rate under benchmark hammering; coalesces burst.
const templateListCache = new SimpleCache<string, any>(10000);
const templateListInflight = new Map<string, Promise<any>>();

// Process-local guard: only one batch egg import at a time (a full repo
// takes minutes and burns the GitHub rate budget; overlaps double both).
// Cross-instance duplication is bounded by the GitHub 403s failing the run.
let batchImportInFlight = false;

registerCacheStats('templates.list', () => templateListCache.stats());

// Lean select for the list. It carries exactly what a row renders, plus a
// variables *count* rather than the definitions themselves: with 250 imported
// Pterodactyl eggs the definitions alone were 532KB of the 940KB payload (and
// `features` another 146KB), none of which the list displays. Anything that
// needs the definitions (the create wizard, the edit modal) fetches
// `GET /api/templates/:id`, which still returns the full record.
const templateListSelect = {
  id: true,
  name: true,
  description: true,
  author: true,
  version: true,
  image: true,
  defaultImage: true,
  nestId: true,
  createdAt: true,
  updatedAt: true,
  // Required by frontend list rendering:
  supportedPorts: true,
  allocatedMemoryMb: true,
  allocatedCpuCores: true,
  allocatedDiskMb: true,
  variables: true,
  nest: { select: { id: true, name: true, icon: true } },
} as const;

function clearTemplateCache() {
  templateListCache.clear();
  // Cross-worker/host coherence for the process-local list cache (contract
  // documented in lib/cache.ts): local clear + broadcast to siblings.
  publishCacheInvalidate('template', { flushAll: true });
}

/** Template disk defaults: 1 GiB floor, 1 TiB ceiling, 10 GiB when omitted. */
function normalizeTemplateDiskMb(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 10240;
  return Math.min(1048576, Math.max(1024, Math.floor(parsed)));
}

// Apply remote template invalidations from sibling workers/hosts.
void subscribeCacheInvalidations((channel) => {
  if (channel === 'template') templateListCache.clear();
});

// Catalog permission via the request Principal when one is attached (exact
// canonical match, intersected with the API-key ceiling, so targeted grants
// work); the flat-array hasGrant path is the legacy/test fallback and still
// admits '*' and admin.write for any concrete permission.
const ensurePermission = (
	request: FastifyRequest,
	reply: FastifyReply,
	requiredPermission: string,
) => {
	const principal = requestRbacPrincipal(request);
	const allowed = principal !== null
		? flatPrincipalPermission(principal, requiredPermission)
		: hasGrant(request.user?.permissions ?? [], requiredPermission);
	if (allowed) return true;
	apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions");
	return false;
};

/**
 * Reply shape shared by the batch importers: 207 when some entries failed,
 * 200 otherwise, with per-entry source so the panel can show where a template
 * came from (#451).
 */
function sendImportResult(
	request: FastifyRequest,
	reply: FastifyReply,
	result: ReturnType<typeof summarizeImport>,
	logMessage: string,
) {
	request.log.info(
		{ imported: result.imported, skipped: result.skipped, failed: result.failed },
		logMessage,
	);
	if (result.imported > 0) clearTemplateCache();
	if (result.failed > 0) {
		return reply.status(207).send({
			success: false,
			code: ErrorCodes.IMPORT_PARTIAL_FAILURE,
			data: result,
		});
	}
	return reply.send({ success: true, data: result });
}

/** Drop the legacy features.recommendedDiskMb duplicate (allocatedDiskMb wins). */
function stripLegacyTemplateFeatures(
	features: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
	const { recommendedDiskMb: _legacy, ...rest } = (features ?? {}) as Record<string, unknown>;
	return rest;
}

export async function templateRoutes(app: FastifyInstance) {
	// Using shared prisma instance from db.ts

	// List all templates — optimized for max throughput (benchmark hot-path)
	// Supports ?page &limit &nestId &full=1 (full includes installScript).
	// Standard page/limit pagination (page 1, limit 50 max 100); always returns
	// pagination metadata.
	app.get(
		"/",
		{ schema: { summary: "List server templates", description: "List available server templates with page/limit pagination and nest filtering.", tags: ["Templates"], querystring: { type: "object", properties: { page: { type: "integer", minimum: 1, maximum: 100000, default: 1 }, limit: { type: "integer", minimum: 1, maximum: 100, default: 50 }, nestId: { type: "string" }, full: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const query = request.query as { page?: number; limit?: number; nestId?: string; full?: string };
			const page = Math.max(1, Math.floor(Number(query.page ?? 1)) || 1);
			const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit ?? 50)) || 50));
			const offset = (page - 1) * limit;
			const nestId = typeof query.nestId === "string" && query.nestId ? query.nestId : null;
			const wantFull = query.full === "1" || query.full === "true";

			const cacheKey = `${request.user.userId}:${page}:${limit}:${nestId ?? ""}:${wantFull?1:0}`;
			const hit = templateListCache.get(cacheKey);
			if (hit) {
				reply.header("X-Cache", "HIT");
				reply.header("content-type", "application/json; charset=utf-8");
				return reply.send(hit);
			}
			const inflight = templateListInflight.get(cacheKey);
			if (inflight) {
				const data = await inflight;
				reply.header("X-Cache", "HIT-inflight");
				reply.header("content-type", "application/json; charset=utf-8");
				return reply.send(data);
			}

			const has = ensurePermission(request, reply, "template.read");
			if (!has) return reply;

			const p = (async () => {
				const where = nestId ? { nestId } : {};
				const [templates, total] = await Promise.all([
					prisma.serverTemplate.findMany({
						where,
						orderBy: { createdAt: "desc" },
						take: limit,
						skip: offset,
						select: wantFull ? undefined : (templateListSelect as any),
						include: wantFull ? { nest: { select: { id: true, name: true, icon: true } } } : undefined,
					} as any),
					prisma.serverTemplate.count({ where }),
				]);
				// Shape the count like the field the row reads; the full variant
				// keeps its definitions and omits the count.
				const data = wantFull
					? templates
					: (templates as any[]).map((row) => {
							// Reduce the JSON array to the count the list renders; the
							// definitions never need to cross the wire here.
							const { variables, ...rest } = row;
							return {
								...rest,
								variablesCount: Array.isArray(variables) ? variables.length : 0,
							};
						});
				const payload = { success: true, data, pagination: buildPaginationMeta(page, limit, total) };
				// Pre-serialized: warm hits skip Fastify's stringify entirely.
				const responseStr = JSON.stringify(payload);
				// 10s TTL for lean list, 5s for full (heavier)
				templateListCache.set(cacheKey, responseStr, wantFull ? 5000 : 10000);
				return responseStr;
			})();

			templateListInflight.set(cacheKey, p);
			try {
				const data = await p;
				reply.header("X-Cache", "MISS");
				reply.header("content-type", "application/json; charset=utf-8");
				return reply.send(data);
			} finally {
				templateListInflight.delete(cacheKey);
			}
		},
	);

	// Get template details
	app.get(
		"/:templateId",
		{ schema: { summary: "Get a server template", description: "Retrieve a server template by ID.", tags: ["Templates"], params: { type: "object", required: ['templateId'], properties: { templateId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const has = ensurePermission(
				request,
				reply,
				"template.read",
			);
			if (!has) return reply;
			const { templateId } = request.params as { templateId: string };

			const template = await prisma.serverTemplate.findUnique({
				where: { id: templateId },
				include: {
					nest: {
						select: { id: true, name: true, icon: true },
					},
				},
			});

			if (!template) {
				return apiError(reply, 404, ErrorCodes.TEMPLATE_NOT_FOUND, "Template not found");
			}

			return reply.send(serialize({ success: true, data: template }));
		},
	);

	// Create template (admin only)
	app.post(
		"/",
		{ schema: { summary: "Create a server template", description: "Create a server template from its configuration and installation settings.", tags: ["Templates"], response: { 201: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const has = ensurePermission(
				request,
				reply,
				"template.create",
			);
			if (!has) return reply;
			const {
				name,
				description,
				author,
				version,
				image,
				images,
				defaultImage,
				installImage,
				installEntrypoint,
				startup,
				stopCommand,
				sendSignalTo,
				variables,
				installScript,
				overview,
				configFile,
				supportedPorts,
				allocatedMemoryMb,
				allocatedCpuCores,
				allocatedDiskMb,
				features,
				nestId,
			} = request.body as {
				name: string;
				description?: string;
				author: string;
				version: string;
				image: string;
				images?: Array<{ name: string; label?: string; image: string }>;
				defaultImage?: string;
				installImage?: string;
				installEntrypoint?: string;
				startup: string;
				stopCommand: string;
				sendSignalTo: "SIGTERM" | "SIGINT" | "SIGKILL";
				variables: any[];
				installScript?: string;
				overview?: string | null;
				configFile?: string;
				supportedPorts: number[];
				allocatedMemoryMb: number;
				allocatedCpuCores: number;
				allocatedDiskMb?: number;
				features?: Record<string, any>;
				nestId?: string | null;
			};

			const normalizedDiskMb = normalizeTemplateDiskMb(allocatedDiskMb);

			let normalizedOverview: string | null;
			try {
				normalizedOverview = normalizeOverview(overview) ?? null;
			} catch (err: any) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, err.message);
			}

			const existing = await prisma.serverTemplate.findUnique({
				where: { name },
			});
			if (existing) {
				return apiError(
					reply,
					409,
					ErrorCodes.TEMPLATE_NAME_TAKEN,
					`A template named "${name}" already exists`,
					{ params: { name } },
				);
			}

			const template = await prisma.serverTemplate.create({
				data: {
					name,
					description,
					author,
					version,
					image,
					images: Array.isArray(images) ? images : [],
					defaultImage: defaultImage || null,
					installImage,
					installEntrypoint: installEntrypoint || "bash",
					startup,
					stopCommand,
					sendSignalTo,
					variables:
						typeof variables === "string"
							? JSON.parse(variables)
							: Array.isArray(variables)
								? variables
								: [],
					installScript,
					overview: normalizedOverview,
					supportedPorts,
					allocatedMemoryMb,
					allocatedCpuCores,
					allocatedDiskMb: normalizedDiskMb,
					features: {
						// #433: a template created without a runtime policy records the
						// legacy-equivalent profile explicitly instead of inheriting it
						// implicitly from the agent's migration defaults.
						...withExplicitRuntimePolicy(stripLegacyTemplateFeatures(features)),
						...(configFile ? { configFile } : {}),
					},
					nestId: nestId || null,
				},
				include: {
					nest: {
						select: { id: true, name: true, icon: true },
					},
				},
			});

			clearTemplateCache();
			reply.status(201).send({ success: true, data: template });
			const wsGateway = app.wsGateway;
			if (wsGateway?.pushToAdminSubscribers) {
				wsGateway.pushToAdminSubscribers("template_created", {
					type: "template_created",
					template,
					createdBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Update template
	app.put(
		"/:templateId",
		{ schema: { summary: "Update a server template", description: "Update a server template by ID.", tags: ["Templates"], params: { type: "object", required: ['templateId'], properties: { templateId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const has = ensurePermission(
				request,
				reply,
				"template.update",
			);
			if (!has) return reply;
			const { templateId } = request.params as { templateId: string };
			const { images, defaultImage } = request.body as {
				images?: Array<{ name: string; label?: string; image: string }>;
				defaultImage?: string;
			};

			const template = await prisma.serverTemplate.findUnique({
				where: { id: templateId },
			});

			if (!template) {
				return apiError(reply, 404, ErrorCodes.TEMPLATE_NOT_FOUND, "Template not found");
			}

			const {
				name,
				description,
				author,
				version,
				image,
				installImage,
				installEntrypoint,
				startup,
				stopCommand,
				sendSignalTo,
				variables,
				installScript,
				overview,
				configFile,
				supportedPorts,
				allocatedMemoryMb,
				allocatedCpuCores,
				allocatedDiskMb,
				features,
				nestId,
			} = request.body as {
				name?: string;
				description?: string;
				author?: string;
				version?: string;
				image?: string;
				installImage?: string;
				installEntrypoint?: string;
				startup?: string;
				stopCommand?: string;
				sendSignalTo?: "SIGTERM" | "SIGINT" | "SIGKILL";
				variables?: any[];
				installScript?: string;
				overview?: string | null;
				configFile?: string;
				supportedPorts?: number[];
				allocatedMemoryMb?: number;
				allocatedCpuCores?: number;
				allocatedDiskMb?: number;
				nestId?: string | null;
				features?: Record<string, any>;
			};
			const nextData: Record<string, unknown> = {};
			if (name !== undefined) nextData.name = name;
			if (description !== undefined) nextData.description = description;
			if (author !== undefined) nextData.author = author;
			if (version !== undefined) nextData.version = version;
			if (image !== undefined) nextData.image = image;
			if (installImage !== undefined) nextData.installImage = installImage;
			if (installEntrypoint !== undefined) nextData.installEntrypoint = installEntrypoint;
			if (startup !== undefined) nextData.startup = startup;
			if (stopCommand !== undefined) nextData.stopCommand = stopCommand;
			if (sendSignalTo !== undefined) nextData.sendSignalTo = sendSignalTo;
			if (variables !== undefined)
				nextData.variables =
					typeof variables === "string"
						? JSON.parse(variables)
						: Array.isArray(variables)
							? variables
							: [];
			if (installScript !== undefined) nextData.installScript = installScript;
			if (overview !== undefined) {
				try {
					nextData.overview = normalizeOverview(overview) ?? null;
				} catch (err: any) {
					return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, err.message);
				}
			}
			if (supportedPorts !== undefined)
				nextData.supportedPorts = supportedPorts;
			if (allocatedMemoryMb !== undefined)
				nextData.allocatedMemoryMb = allocatedMemoryMb;
			if (allocatedCpuCores !== undefined)
				nextData.allocatedCpuCores = allocatedCpuCores;
			if (allocatedDiskMb !== undefined) {
				nextData.allocatedDiskMb = normalizeTemplateDiskMb(allocatedDiskMb);
			}
			if (features !== undefined) {
				nextData.features = {
					...stripLegacyTemplateFeatures(features),
					...(configFile ? { configFile } : {}),
				};
			} else if (configFile !== undefined) {
				nextData.features = {
					...stripLegacyTemplateFeatures(template.features as Record<string, unknown>),
					configFile,
				};
			}
			if (images) {
				nextData.images = Array.isArray(images) ? images : [];
			}
			if (defaultImage !== undefined) {
				nextData.defaultImage = defaultImage || null;
			}
			if (nestId !== undefined) nextData.nestId = nestId || null;

			const updated = await prisma.serverTemplate.update({
				where: { id: templateId },
				data: nextData as any,
				include: {
					nest: {
						select: { id: true, name: true, icon: true },
					},
				},
			});

			clearTemplateCache();
			reply.send(serialize({ success: true, data: updated }));

			const wsGateway = app.wsGateway;
			if (wsGateway?.pushToAdminSubscribers) {
				wsGateway.pushToAdminSubscribers("template_updated", {
					type: "template_updated",
					templateId,
					updatedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Delete template
	app.delete(
		"/:templateId",
		{ schema: { summary: "Delete a server template", description: "Delete a server template by ID when it is not in use.", tags: ["Templates"], params: { type: "object", required: ['templateId'], properties: { templateId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const has = ensurePermission(
				request,
				reply,
				"template.delete",
			);
			if (!has) return reply;
			const { templateId } = request.params as { templateId: string };

			// Check if template is in use
			const inUse = await prisma.server.findFirst({
				where: { templateId },
			});

			if (inUse) {
				return apiError(reply, 409, ErrorCodes.TEMPLATE_IN_USE, "Cannot delete template that is in use");
			}

			await prisma.serverTemplate.delete({ where: { id: templateId } });

			clearTemplateCache();
			reply.send({ success: true });
			const wsGateway = app.wsGateway;
			if (wsGateway?.pushToAdminSubscribers) {
				wsGateway.pushToAdminSubscribers("template_deleted", {
					type: "template_deleted",
					templateId,
					deletedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Import Pterodactyl egg (single) — uses structured error-returning API
	app.post(
		"/import-pterodactyl",
		{ schema: { summary: "Import a Pterodactyl template", description: "Import a Pterodactyl template.", tags: ["Templates"], response: { 201: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const has = ensurePermission(
				request,
				reply,
				"template.create",
			);
			if (!has) return reply;

			const egg = request.body as Record<string, any>;
			const { nestId } = request.body as { nestId?: string };

			// Validate nestId if provided
			if (nestId) {
				const nest = await prisma.nest.findUnique({ where: { id: nestId } });
				if (!nest) {
					return apiError(reply, 400, ErrorCodes.NEST_NOT_FOUND, "Nest not found");
				}
			}

			// Use the safe import API that returns structured errors
			const safeResult = importPterodactylEggSafe(egg, { nestId: nestId || null });

			// If there are error-severity validation issues, return 422 with structured errors
			const blockingErrors = safeResult.errors.filter((e) => e.severity === "error");
			if (blockingErrors.length > 0) {
				return reply.status(422).send({
					error: "Egg validation failed",
					code: ErrorCodes.IMPORT_INVALID_FORMAT,
					errors: safeResult.errors,
				});
			}

			// Conversion succeeded — but check for warnings
			if (!safeResult.result) {
				// Shouldn't happen if no blocking errors, but guard against it
				return reply.status(422).send({
					error: "Egg conversion produced no result",
					code: ErrorCodes.IMPORT_CONVERSION_FAILED,
					errors: safeResult.errors,
				});
			}

			const converted = safeResult.result;

			// Check for duplicate name
			const existing = await prisma.serverTemplate.findUnique({
				where: { name: converted.name },
			});
			if (existing) {
				return apiError(reply, 409, ErrorCodes.TEMPLATE_NAME_TAKEN, `A template with the name '${converted.name}' already exists`, { params: { name: converted.name } });
			}

			// Determine nest — auto-create from egg category if no nestId provided
			let resolvedNestId = nestId || null;
			if (!resolvedNestId && egg._category) {
				const existingNest = await prisma.nest.findFirst({
					where: { name: egg._category },
				});
				if (existingNest) {
					resolvedNestId = existingNest.id;
				} else {
					const newNest = await prisma.nest.create({
						data: { name: egg._category },
					});
					resolvedNestId = newNest.id;
				}
			}

			const template = await prisma.serverTemplate.create({
				data: {
					name: converted.name,
					description: converted.description,
					author: converted.author,
					version: converted.version,
					image: converted.image,
					images: converted.images as any,
					defaultImage: converted.defaultImage,
					installImage: converted.installImage,
					installEntrypoint: converted.installEntrypoint,
					startup: converted.startup,
					stopCommand: converted.stopCommand,
					sendSignalTo: converted.sendSignalTo,
					variables: converted.variables as any,
					installScript: converted.installScript,
					supportedPorts: converted.supportedPorts,
					allocatedMemoryMb: converted.allocatedMemoryMb,
					allocatedCpuCores: converted.allocatedCpuCores,
					allocatedDiskMb: converted.allocatedDiskMb,
					features: converted.features as any,
					nestId: resolvedNestId,
				},
			});

			// Include warnings in the response even on success
			const response: Record<string, any> = { success: true, data: template };
			if (safeResult.errors.length > 0) {
				response.warnings = safeResult.errors.filter((e) => e.severity === "warning");
			}

			clearTemplateCache();
			reply.status(201).send(response);
			const wsGateway = app.wsGateway;
			if (wsGateway?.pushToAdminSubscribers) {
				wsGateway.pushToAdminSubscribers("template_created", {
					type: "template_created",
					template,
					createdBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			return reply;
		},
	);

	// Import all Pterodactyl game eggs from GitHub (batch with partial-failure)
	app.post(
		"/import-pterodactyl-batch",
		{ schema: { summary: "Import Pterodactyl templates", description: "Import every egg from a Pterodactyl eggs repository.", tags: ["Templates"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const has = ensurePermission(request, reply, "template.create");
			if (!has) return reply;

			const { nestId, repoUrl } = request.body as { nestId?: string; repoUrl?: string };
			if (nestId) {
				const nest = await prisma.nest.findUnique({ where: { id: nestId } });
				if (!nest) {
					return apiError(reply, 400, ErrorCodes.NEST_NOT_FOUND, "Nest not found");
				}
			}

			let repo: string;
			try {
				repo = parseGithubOwnerRepo(repoUrl);
			} catch {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid GitHub repository. Expected owner/repo (e.g. pterodactyl/game-eggs).");
			}

			if (batchImportInFlight) {
				return apiError(reply, 409, ErrorCodes.IMPORT_IN_PROGRESS, "A batch import is already in progress. Wait for it to finish.");
			}
			batchImportInFlight = true;
			try {
				let treePaths: string[];
				try {
					treePaths = await listRepositoryFiles(repo);
				} catch (err: any) {
					request.log.error({ err, repo }, "Failed to fetch the eggs repository tree");
					return apiError(reply, 502, ErrorCodes.IMPORT_FETCH_FAILED, `Failed to fetch egg list from GitHub: ${err.message}`, { params: { message: err.message } });
				}
				const entries = treePaths
					.filter((path) => isEggPath(path))
					.map((path) => ({ source: "pterodactyl" as const, repo, path }));

				request.log.info({ repo, count: entries.length }, "Found eggs in repo");

				const results = await importEggEntries(entries, {
					nestId: nestId || null,
					treePathsByRepo: { [repo]: treePaths },
				});
				return sendImportResult(request, reply, summarizeImport(results), "Batch import complete");
			} finally {
				batchImportInFlight = false;
			}
		},
	);

	// Import Catalyst-maintained templates first, then the remaining upstream
	// Pterodactyl eggs. A valid curated manifest remains an explicit override.
	app.post(
		"/import-defaults",
		{ schema: { summary: "Import the default templates", description: "Import Catalyst-maintained templates and fall back to the remaining Pterodactyl eggs; a curated manifest overrides the automatic set.", tags: ["Templates"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const has = ensurePermission(request, reply, "template.create");
			if (!has) return reply;

			const { nestId } = request.body as { nestId?: string };
			if (nestId) {
				const nest = await prisma.nest.findUnique({ where: { id: nestId } });
				if (!nest) {
					return apiError(reply, 400, ErrorCodes.NEST_NOT_FOUND, "Nest not found");
				}
			}

			if (batchImportInFlight) {
				return apiError(reply, 409, ErrorCodes.IMPORT_IN_PROGRESS, "A batch import is already in progress. Wait for it to finish.");
			}
			batchImportInFlight = true;
			try {
				let catalystTree: string[];
				try {
					catalystTree = await listRepositoryFiles(CATALYST_TEMPLATES_REPO);
				} catch (err: any) {
					request.log.error({ err }, "Failed to fetch the templates repository tree");
					return apiError(reply, 502, ErrorCodes.IMPORT_FETCH_FAILED, `Failed to fetch the default template list from GitHub: ${err.message}`, { params: { message: err.message } });
				}

				// The manifest is optional: the repository may not publish one yet.
				let manifest: unknown = null;
				if (catalystTree.includes(DEFAULTS_MANIFEST_PATH)) {
					try {
						manifest = JSON.parse(await fetchRepositoryText(CATALYST_TEMPLATES_REPO, DEFAULTS_MANIFEST_PATH));
					} catch (err: any) {
						request.log.warn({ err }, "Ignoring an unreadable default template manifest");
					}
				}

				const manifestEntries = parseDefaultsManifest(manifest);
				const needsPterodactylTree =
					manifestEntries.length === 0 ||
					manifestEntries.some((entry) => entry.source === "pterodactyl");
				let pterodactylTree: string[] = [];
				let pterodactylTreeFailed = false;
				let pterodactylTreeErrorMessage = "";
				if (needsPterodactylTree) {
					try {
						pterodactylTree = await listRepositoryFiles(DEFAULT_EGGS_REPO);
					} catch (err: any) {
						pterodactylTreeFailed = true;
						pterodactylTreeErrorMessage = err?.message ?? String(err);
						request.log.warn({ err, repo: DEFAULT_EGGS_REPO }, "Failed to fetch the fallback egg repository tree");
					}
				}

				const entries = resolveDefaultEntries(manifest, catalystTree, pterodactylTree);
				const treePathsByRepo: Record<string, readonly string[]> = { [CATALYST_TEMPLATES_REPO]: catalystTree };
				if (needsPterodactylTree) treePathsByRepo[DEFAULT_EGGS_REPO] = pterodactylTree;
				for (const repo of reposFor(entries)) {
					if (treePathsByRepo[repo]) continue;
					try {
						treePathsByRepo[repo] = await listRepositoryFiles(repo);
					} catch (err: any) {
						// Without the upstream tree every such entry fails with a
						// fetch error below; the Catalyst half still imports.
						request.log.warn({ err, repo }, "Failed to fetch a designated egg repository tree");
					}
				}

				const results: TemplateImportOutcome[] = await importDefaultEggEntries(entries, {
					nestId: nestId || null,
					treePathsByRepo,
				});
				if (manifestEntries.length === 0 && pterodactylTreeFailed) {
					results.push({
						status: "failed",
						egg: DEFAULT_EGGS_REPO,
						source: "pterodactyl",
						path: "",
						errors: [{
							code: "FETCH_FAILED",
							message: `Failed to fetch fallback egg list from GitHub: ${pterodactylTreeErrorMessage}`,
							field: "",
							severity: "error",
						}],
					});
				}
				return sendImportResult(request, reply, summarizeImport(results), "Default template import complete");
			} finally {
				batchImportInFlight = false;
			}
		},
	);
}
