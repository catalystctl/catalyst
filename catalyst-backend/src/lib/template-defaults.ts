/**
 * "Current Defaults" (issue #451).
 *
 * A valid `templates.json` manifest is a curated override for operators who
 * want to import a specific set. Without one, the import contains every
 * Catalyst-maintained egg followed by the remaining upstream Pterodactyl eggs.
 * The phased importer gives Catalyst preference when both repositories provide
 * the same template.
 *
 * The optional manifest has this shape:
 *
 *   {
 *     "version": 1,
 *     "defaults": [
 *       { "source": "catalyst", "path": "games/survival/enshrouded/egg-enshrouded-catalyst.json" },
 *       { "source": "pterodactyl", "path": "games/sandbox/fabric/egg-fabric.json" }
 *     ]
 *   }
 */
import type { EggEntry, TemplateImportSource } from "./template-import.js";

/** The repository that publishes the default template set. */
export const CATALYST_TEMPLATES_REPO = "catalystctl/catalyst-templates";
/** Upstream eggs a default entry may point at instead. */
export const DEFAULT_EGGS_REPO = "pterodactyl/game-eggs";
/** Manifest file at the repository root. */
export const DEFAULTS_MANIFEST_PATH = "templates.json";

const EGG_PATH_RE = /egg[._-][^/]*\.json$/i;

/** True for a repository path that looks like an egg JSON blob. */
export function isEggPath(path: string): boolean {
	return typeof path === "string" && path.endsWith(".json") && EGG_PATH_RE.test(path);
}

function sourceRepo(source: TemplateImportSource): string {
	return source === "catalyst" ? CATALYST_TEMPLATES_REPO : DEFAULT_EGGS_REPO;
}

function normalizeSource(value: unknown): TemplateImportSource | null {
	return value === "catalyst" || value === "pterodactyl" ? value : null;
}

/**
 * Parse a defaults manifest into entries. Entries with an unknown source, a
 * missing path or a path that is not an egg are dropped rather than failing
 * the whole import: one bad line must not disable the button.
 */
export function parseDefaultsManifest(manifest: unknown): EggEntry[] {
	const defaults = (manifest as { defaults?: unknown })?.defaults;
	if (!Array.isArray(defaults)) return [];
	const entries: EggEntry[] = [];
	for (const raw of defaults) {
		if (!raw || typeof raw !== "object") continue;
		const source = normalizeSource((raw as { source?: unknown }).source);
		const path = (raw as { path?: unknown }).path;
		if (!source || typeof path !== "string" || !isEggPath(path)) continue;
		entries.push({ source, repo: sourceRepo(source), path });
	}
	return entries;
}

function discoverEggEntries(
	treePaths: readonly string[],
	source: TemplateImportSource,
	repo: string,
): EggEntry[] {
	return treePaths
		.filter(isEggPath)
		.sort((a, b) => a.localeCompare(b))
		.map((path) => ({ source, repo, path }));
}

/** Every Catalyst-maintained egg, sorted for deterministic imports. */
export function discoverCatalystDefaults(treePaths: readonly string[]): EggEntry[] {
	return discoverEggEntries(treePaths, "catalyst", CATALYST_TEMPLATES_REPO);
}

/** Every upstream egg available as a fallback, sorted for deterministic imports. */
export function discoverPterodactylDefaults(treePaths: readonly string[]): EggEntry[] {
	return discoverEggEntries(treePaths, "pterodactyl", DEFAULT_EGGS_REPO);
}

/**
 * Use a valid curated manifest when present. Otherwise return Catalyst eggs
 * first and the complete upstream fallback set second.
 */
export function resolveDefaultEntries(
	manifest: unknown,
	treePaths: readonly string[],
	pterodactylTreePaths: readonly string[] = [],
): EggEntry[] {
	const fromManifest = parseDefaultsManifest(manifest);
	if (fromManifest.length > 0) return fromManifest;
	return [
		...discoverCatalystDefaults(treePaths),
		...discoverPterodactylDefaults(pterodactylTreePaths),
	];
}

/** The repositories an entry list touches, so each tree is fetched once. */
export function reposFor(entries: readonly EggEntry[]): string[] {
	return Array.from(new Set(entries.map((entry) => entry.repo)));
}
