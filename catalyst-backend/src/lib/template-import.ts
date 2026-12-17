/**
 * Template imports from a GitHub repository (issues #450, #451).
 *
 * Two callers share this: the "Import All" Pterodactyl egg importer, and the
 * "Current Defaults" import that prefers Catalyst-maintained templates before
 * filling the remainder from upstream Pterodactyl eggs. A curated manifest can
 * still select a specific set.
 *
 * One imported egg results in one `TemplateImportOutcome`, so both callers can
 * report per-entry status and source instead of a bare count.
 */
import { prisma } from "../db.js";
import { fetchRepositoryText, githubRawFileUrl } from "./github-repo.js";
import { importPterodactylEggSafe } from "../utils/egg-import.js";
import type { ImportError } from "../utils/egg-import.js";
import { findOverviewFile, normalizeOverview } from "./template-overview.js";
import { fetchWithTimeout } from "./http-fetch.js";

export type TemplateImportSource = "catalyst" | "pterodactyl";

export type TemplateImportOutcome =
	| { status: "imported"; name: string; template: any; source: TemplateImportSource; path: string }
	| { status: "skipped"; name: string; source: TemplateImportSource; path: string }
	| { status: "failed"; egg: string; source: TemplateImportSource; path: string; errors: ImportError[] };

export interface EggEntry {
	/** Repository the egg is fetched from (`owner/repo`). */
	repo: string;
	/** Repo-relative path of the egg JSON. */
	path: string;
	/** Which side maintains this version of the template. */
	source: TemplateImportSource;
}

const BRANCH = "main";
/** Concurrency cap: GitHub's unauthenticated budget and the DB both care. */
const BATCH_SIZE = 5;

/**
 * Key used only to prefer a Catalyst template over an upstream duplicate.
 * Database uniqueness still uses the exact template name.
 */
export function templatePreferenceKey(name: string): string {
	return name
		.trim()
		.replace(/\s*\(catalyst\)\s*$/i, "")
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
}

/** Derive the nest category from the first directory of an egg's path. */
function categoryOf(path: string): string | undefined {
	return path.split("/")[0]?.replace(/_/g, " ") || undefined;
}

/** Import one repository egg, keeping a README beside it as the overview. */
export async function importEggFromRepository(
	entry: EggEntry,
	options: {
		nestId?: string | null;
		treePaths?: readonly string[];
		preferredTemplateNames?: ReadonlySet<string>;
	} = {},
): Promise<TemplateImportOutcome> {
	const treePaths = options.treePaths ?? [];
	let eggData: Record<string, any>;
	let overview: string | null = null;
	try {
		const rawUrl = githubRawFileUrl(entry.repo, BRANCH, entry.path);
		const res = await fetchWithTimeout(rawUrl, { headers: { "User-Agent": "Catalyst-Panel" } });
		if (!res.ok) {
			throw new Error(`HTTP ${res.status}`);
		}
		eggData = (await res.json()) as Record<string, any>;

		const category = categoryOf(entry.path);
		if (category && !eggData._category) {
			eggData._category = category;
		}

		// The operator guide beside the egg (#450). A missing or unreadable
		// README leaves the overview empty rather than failing the import.
		const readmePath = findOverviewFile(treePaths, entry.path);
		if (readmePath) {
			try {
				overview = normalizeOverview(await fetchRepositoryText(entry.repo, readmePath)) ?? null;
			} catch {
				overview = null;
			}
		}
	} catch (err: any) {
		return {
			status: "failed",
			egg: entry.path,
			source: entry.source,
			path: entry.path,
			errors: [{
				code: "FETCH_FAILED",
				message: `Failed to fetch or parse egg from GitHub: ${err.message}`,
				field: "",
				severity: "error",
			}],
		};
	}

	const eggName = String(eggData.name || entry.path).trim() || "(unnamed)";
	const safeResult = importPterodactylEggSafe(eggData, { nestId: options.nestId || null });
	if (safeResult.errors.some((e) => e.severity === "error") || !safeResult.result) {
		return { status: "failed", egg: eggName, source: entry.source, path: entry.path, errors: safeResult.errors };
	}
	const converted = safeResult.result;

	if (options.preferredTemplateNames?.has(templatePreferenceKey(converted.name))) {
		return { status: "skipped", name: converted.name, source: entry.source, path: entry.path };
	}

	try {
		const existing = await prisma.serverTemplate.findUnique({ where: { name: converted.name } });
		if (existing) {
			return { status: "skipped", name: converted.name, source: entry.source, path: entry.path };
		}

		// Auto-create the nest from the egg category. Upsert so concurrent
		// imports do not duplicate nests.
		let resolvedNestId = options.nestId || null;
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
				overview,
				supportedPorts: converted.supportedPorts,
				allocatedMemoryMb: converted.allocatedMemoryMb,
				allocatedCpuCores: converted.allocatedCpuCores,
				allocatedDiskMb: converted.allocatedDiskMb,
				features: converted.features as any,
				nestId: resolvedNestId,
			},
		});
		return { status: "imported", name: converted.name, template, source: entry.source, path: entry.path };
	} catch (dbErr: any) {
		// Concurrent importers racing on the same name hit the unique
		// constraint: treat as skip, not failure.
		if (dbErr?.code === "P2002") {
			return { status: "skipped", name: converted.name, source: entry.source, path: entry.path };
		}
		return {
			status: "failed",
			egg: eggName,
			source: entry.source,
			path: entry.path,
			errors: [{
				code: "DB_WRITE_FAILED",
				message: `Failed to write template to database: ${dbErr.message}`,
				field: "",
				severity: "error",
			}],
		};
	}
}

/** Import a list of eggs, a few at a time, preserving entry order in results. */
export async function importEggEntries(
	entries: readonly EggEntry[],
	options: {
		nestId?: string | null;
		treePathsByRepo?: Record<string, readonly string[]>;
		preferredTemplateNames?: ReadonlySet<string>;
	} = {},
): Promise<TemplateImportOutcome[]> {
	const results: TemplateImportOutcome[] = [];
	for (let i = 0; i < entries.length; i += BATCH_SIZE) {
		const batch = entries.slice(i, i + BATCH_SIZE);
		const batchResults = await Promise.all(
			batch.map((entry) =>
				importEggFromRepository(entry, {
					nestId: options.nestId,
					treePaths: options.treePathsByRepo?.[entry.repo],
					preferredTemplateNames: options.preferredTemplateNames,
				}),
			),
		);
		results.push(...batchResults);
	}
	return results;
}

/**
 * Import Catalyst entries before considering fallback entries. Names claimed by
 * Catalyst are skipped upstream, including case/space variants and a trailing
 * "(Catalyst)" marker. Fetch failures do not claim a name because no template
 * name was available; validation and database failures do claim it.
 */
export async function importDefaultEggEntries(
	entries: readonly EggEntry[],
	options: { nestId?: string | null; treePathsByRepo?: Record<string, readonly string[]> } = {},
): Promise<TemplateImportOutcome[]> {
	const catalystEntries = entries.filter((entry) => entry.source === "catalyst");
	const fallbackEntries = entries.filter((entry) => entry.source !== "catalyst");
	const catalystResults = await importEggEntries(catalystEntries, options);
	const preferredTemplateNames = new Set(
		catalystResults.flatMap((result) => {
			if (
				result.status === "failed" &&
				!result.errors.some((error) => error.code !== "FETCH_FAILED")
			) {
				return [];
			}
			const name = result.status === "failed" ? result.egg : result.name;
			return name ? [templatePreferenceKey(name)] : [];
		}),
	);
	const fallbackResults = await importEggEntries(fallbackEntries, {
		...options,
		preferredTemplateNames,
	});
	return [...catalystResults, ...fallbackResults];
}

/** Total/summary shape both import routes return. */
export function summarizeImport(results: readonly TemplateImportOutcome[]) {
	const imported = results.filter((r) => r.status === "imported");
	const skipped = results.filter((r) => r.status === "skipped");
	const failed = results.filter((r) => r.status === "failed");
	return {
		total: results.length,
		imported: imported.length,
		skipped: skipped.length,
		failed: failed.length,
		importedTemplates: imported.map((r) => r.name),
		skippedTemplates: skipped.map((r) => r.name),
		importedEntries: imported.map((r) => ({ name: r.name, source: r.source, path: r.path })),
		skippedEntries: skipped.map((r) => ({ name: r.name, source: r.source, path: r.path })),
		failedEggs: failed.map((r) => ({ egg: r.egg, source: r.source, path: r.path, errors: r.errors })),
	};
}
