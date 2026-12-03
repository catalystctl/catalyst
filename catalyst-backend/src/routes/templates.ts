import { prisma } from "../db.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { hasGrant } from "../lib/permissions";
import { serialize } from "../utils/serialize";
import {
	fetchRepositoryText,
	githubRawFileUrl,
	githubRepoTreeUrl,
	listRepositoryFiles,
	parseGithubOwnerRepo,
} from "../lib/github-repo";
import { findOverviewFile, normalizeOverview } from "../lib/template-overview";
import { importPterodactylEggSafe } from "../utils/egg-import";
import type { ImportError } from "../utils/egg-import";
import { SimpleCache } from "../lib/cache.js";
import { registerCacheStats } from "../lib/cache.js";
import { publishCacheInvalidate, subscribeCacheInvalidations } from "../lib/event-bus.js";
import { apiError } from "../lib/http-error";
import { ErrorCodes } from "../shared-types";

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
subscribeCacheInvalidations((channel) => {
  if (channel === 'template') templateListCache.clear();
});

// Catalog permission via the request grant set — hasGrant admits '*', and
// admin.write for any concrete permission. Reading request.user.permissions
// makes this the API-key scope ceiling.
const ensurePermission = (
	request: FastifyRequest,
	reply: FastifyReply,
	requiredPermission: string,
) => {
	const perms: string[] = (request as any).user?.permissions ?? [];
	if (hasGrant(perms, requiredPermission)) return true;
	apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Insufficient permissions");
	return false;
};

export async function templateRoutes(app: FastifyInstance) {
	// Using shared prisma instance from db.ts

	// List all templates — optimized for max throughput (benchmark hot-path)
	// Supports ?limit &offset &nestId &full=1 (full includes installScript).
	// When no limit is provided, returns all templates (backwards-compatible with frontend list view).
	app.get(
		"/",
		{ schema: { summary: "List server templates", description: "List available server templates with optional pagination and nest filtering.", tags: ["Templates"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const query = request.query as { limit?: string; offset?: string; nestId?: string; full?: string };
			const hasLimitParam = query.limit !== undefined && query.limit !== '';
			const limitRaw = hasLimitParam ? Math.floor(Number(query.limit)) : NaN;
			const limit = hasLimitParam ? (Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 50) : undefined;
			const offsetRaw = Math.floor(Number(query.offset ?? 0));
			const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;
			const nestId = typeof query.nestId === "string" && query.nestId ? query.nestId : null;
			const wantFull = query.full === "1" || query.full === "true";

			const cacheKey = `${request.user.userId}:${limit ?? 'all'}:${offset}:${nestId ?? ""}:${wantFull?1:0}`;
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
				const templates = await prisma.serverTemplate.findMany({
					where,
					orderBy: { createdAt: "desc" },
					...(limit !== undefined ? { take: limit, skip: offset } : {}),
					select: wantFull ? undefined : (templateListSelect as any),
					include: wantFull ? { nest: { select: { id: true, name: true, icon: true } } } : undefined,
				} as any);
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
				const payload = { success: true, data };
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
		{ schema: { summary: "Create a server template", description: "Create a server template from its configuration and installation settings.", tags: ["Templates"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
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
						...(features || {}),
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
					...features,
					...(configFile ? { configFile } : {}),
				};
			} else if (configFile !== undefined) {
				nextData.features = {
					...(template.features as Record<string, unknown>),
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
		{ schema: { summary: "Import a Pterodactyl template", description: "Import a Pterodactyl template.", tags: ["Templates"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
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
		{ schema: { summary: "Import Pterodactyl templates", description: "Import Pterodactyl templates.", tags: ["Templates"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate] },
		async (request: FastifyRequest, reply: FastifyReply) => {
			const has = ensurePermission(
				request,
				reply,
				"template.create",
			);
			if (!has) return reply;

			const { nestId, repoUrl } = request.body as {
				nestId?: string;
				repoUrl?: string;
			};

			// Validate nestId if provided
			if (nestId) {
				const nest = await prisma.nest.findUnique({ where: { id: nestId } });
				if (!nest) {
					return apiError(reply, 400, ErrorCodes.NEST_NOT_FOUND, "Nest not found");
				}
			}

			let GITHUB_REPO: string;
			try {
				GITHUB_REPO = parseGithubOwnerRepo(repoUrl);
			} catch {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Invalid GitHub repository. Expected owner/repo (e.g. pterodactyl/game-eggs).");
			}
			const BRANCH = "main";

			// 1. Fetch the repo tree — host is pinned to api.github.com
			request.log.info({ repo: GITHUB_REPO }, "Fetching Pterodactyl eggs repo tree");
			let treeEntries: Array<{ path: string }>;
			// Whole tree (not just eggs): an egg's README becomes its overview (#450).
			let treePaths: string[] = [];
			try {
				const treeUrl = githubRepoTreeUrl(GITHUB_REPO, BRANCH);
				if (treeUrl.protocol !== "https:" || treeUrl.hostname !== "api.github.com") {
					throw new Error("Refusing non-GitHub API URL");
				}
				const treeRes = await fetch(treeUrl, {
					headers: {
						"User-Agent": "Catalyst-Panel",
						Accept: "application/vnd.github.v3+json",
					},
				});
				if (!treeRes.ok) {
					throw new Error(`GitHub API returned ${treeRes.status}`);
				}
				const treeData = (await treeRes.json()) as any;
				treePaths = (treeData.tree || [])
					.filter((t: any) => t.type === "blob" && typeof t.path === "string")
					.map((t: any) => t.path as string);
				treeEntries = treePaths
					.filter((p) => p.endsWith(".json") && /egg[._-]/i.test(p))
					.map((p) => ({ path: p }));
			} catch (err: any) {
				request.log.error({ err }, "Failed to fetch Pterodactyl eggs repo tree");
				return apiError(reply, 502, ErrorCodes.IMPORT_FETCH_FAILED, `Failed to fetch egg list from GitHub: ${err.message}`, { params: { message: err.message } });
			}

			request.log.info({ count: treeEntries.length }, "Found eggs in repo");

			// Guard against overlapping imports: a full repo takes minutes
			// inline and burns the unauthenticated GitHub budget; a concurrent
			// trigger would double both.
			if (batchImportInFlight) {
				return apiError(reply, 409, ErrorCodes.IMPORT_IN_PROGRESS, "A batch import is already in progress. Wait for it to finish.");
			}
			batchImportInFlight = true;

			try {
				// 2. Download and import each egg with partial-failure handling
				const imported: Array<{ name: string; template: any; path?: string }> = [];
				const skipped: Array<{ name: string; path?: string }> = [];
				const failed: Array<{ egg: string; errors: ImportError[] }> = [];

			// Process eggs in batches of 5 to avoid overwhelming GitHub or the DB
			const BATCH_SIZE = 5;
			for (let i = 0; i < treeEntries.length; i += BATCH_SIZE) {
				const batch = treeEntries.slice(i, i + BATCH_SIZE);
				const batchResults = await Promise.all(
					batch.map(async (entry) => {
						try {
							const rawUrl = githubRawFileUrl(GITHUB_REPO, BRANCH, entry.path);
							if (rawUrl.protocol !== "https:" || rawUrl.hostname !== "raw.githubusercontent.com") {
								throw new Error("Refusing non-GitHub raw URL");
							}
							const eggRes = await fetch(rawUrl, {
								headers: { "User-Agent": "Catalyst-Panel" },
							});
							if (!eggRes.ok) {
								throw new Error(`HTTP ${eggRes.status}`);
							}
							const eggData = await eggRes.json() as Record<string, any>;

							// Derive category from directory path for nest auto-creation
							const category = entry.path.split("/")[0]?.replace(/_/g, " ") || undefined;
							if (category && !eggData._category) {
								eggData._category = category;
							}

							// The operator guide beside the egg (#450). A missing or
							// unreadable README leaves the overview empty.
							let overview: string | null = null;
							const readmePath = findOverviewFile(treePaths, entry.path);
							if (readmePath) {
								try {
									overview = normalizeOverview(await fetchRepositoryText(GITHUB_REPO, readmePath, BRANCH)) ?? null;
								} catch {
									overview = null;
								}
							}

							return { egg: eggData, path: entry.path, overview };
						} catch (err: any) {
							// Fetch/parse failure — record as import failure
							return {
								fetchError: {
									egg: entry.path,
									errors: [{
										code: "FETCH_FAILED",
										message: `Failed to fetch or parse egg from GitHub: ${err.message}`,
										field: "",
										severity: "error" as const,
									}],
								},
							};
						}
					}),
				);

				for (const r of batchResults) {
					// Handle fetch failures
					if ("fetchError" in r && r.fetchError) {
						failed.push(r.fetchError);
						continue;
					}

					const eggData = (r as any).egg;
					const eggName = (eggData.name || (r as any).path || "").trim() || "(unnamed)";

					// Use the safe import API for structured error handling
					const safeResult = importPterodactylEggSafe(eggData, { nestId: nestId || null });

					const blockingErrors = safeResult.errors.filter((e) => e.severity === "error");
					if (blockingErrors.length > 0 || !safeResult.result) {
						failed.push({ egg: eggName, errors: safeResult.errors });
						continue;
					}

					const converted = safeResult.result;

					try {
						// Check for duplicate name (skip, not fail)
						const existing = await prisma.serverTemplate.findUnique({
							where: { name: converted.name },
						});
						if (existing) {
							skipped.push({ name: converted.name, path: (r as any).path });
							continue;
						}

						// Determine nest — auto-create from egg category if no nestId provided.
						// Upsert so concurrent batch imports do not duplicate nests.
						let resolvedNestId = nestId || null;
						if (!resolvedNestId && eggData._category) {
							const nest = await prisma.nest.upsert({
								where: { name: eggData._category },
								create: { name: eggData._category },
								update: {},
								select: { id: true },
							});
							resolvedNestId = nest.id;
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
								overview: (r as any).overview ?? null,
								supportedPorts: converted.supportedPorts,
								allocatedMemoryMb: converted.allocatedMemoryMb,
								allocatedCpuCores: converted.allocatedCpuCores,
								allocatedDiskMb: converted.allocatedDiskMb,
								features: converted.features as any,
								nestId: resolvedNestId,
							},
						});
						imported.push({ name: converted.name, template, path: (r as any).path });
					} catch (dbErr: any) {
						// Concurrent importers racing on the same name hit the
						// unique constraint: treat as skip, not failure.
						if (dbErr?.code === 'P2002') {
							skipped.push({ name: converted.name });
							continue;
						}
						failed.push({
							egg: eggName,
							errors: [{
								code: "DB_WRITE_FAILED",
								message: `Failed to write template to database: ${dbErr.message}`,
								field: "",
								severity: "error",
							}],
						});
					}
				}
			}

			request.log.info(
				{ imported: imported.length, skipped: skipped.length, failed: failed.length },
				"Batch import complete",
			);

			// Invalidate template cache via WebSocket notification
			const wsGateway = app.wsGateway;
			if (wsGateway?.pushToAdminSubscribers) {
				wsGateway.pushToAdminSubscribers("templates_batch_imported", {
					type: "templates_batch_imported",
					imported: imported.length,
					skipped: skipped.length,
					failed: failed.length,
					importedBy: request.user.userId,
					timestamp: new Date().toISOString(),
				});
			}

			const result = {
				total: treeEntries.length,
				imported: imported.length,
				skipped: skipped.length,
				failed: failed.length,
				importedTemplates: imported.map((i) => i.name),
				// Name + source for each entry, so the panel can show where a
				// template came from (#451).
				importedEntries: imported.map((i) => ({ name: i.name, source: "pterodactyl", path: i.path })),
				skippedEntries: skipped.map((s) => ({ name: s.name, source: "pterodactyl", path: s.path })),
				skippedTemplates: skipped.map((s) => s.name),
				failedEggs: failed,
			};

			// Return 207 Multi-Status on partial failure, 200 on full success
			if (imported.length > 0) clearTemplateCache();
			if (failed.length > 0) {
				return reply.status(207).send({
					success: false,
					code: ErrorCodes.IMPORT_PARTIAL_FAILURE,
					data: result,
				});
			}
			return reply.send({ success: true, data: result });
		} finally {
			batchImportInFlight = false;
		}
	},
);
}
