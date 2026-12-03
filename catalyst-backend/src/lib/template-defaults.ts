/**
 * "Current Defaults" (issue #451).
 *
 * The panel recommends one template per game. Where Catalyst maintains that
 * template it comes from `catalystctl/catalyst-templates`; where it does not,
 * the default set points at the specific upstream Pterodactyl egg for that
 * entry. Both halves of that list live in the templates repository so a
 * template and its designated replacement are reviewed together.
 *
 * The repository may publish a manifest at `templates.json`:
 *
 *   {
 *     "version": 1,
 *     "defaults": [
 *       { "source": "catalyst", "path": "games/survival/enshrouded/egg-enshrouded-catalyst.json" },
 *       { "source": "pterodactyl", "path": "games/sandbox/fabric/egg-fabric.json" }
 *     ]
 *   }
 *
 * Without a manifest the whole Catalyst-maintained set (every `egg-*.json` in
 * the repository) is the default set: that is what exists today, and it keeps
 * the import useful before the first manifest is written.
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

/**
 * Every Catalyst-maintained egg in the repository, used when no manifest is
 * published. Sorted so two runs report the same order.
 */
export function discoverCatalystDefaults(treePaths: readonly string[]): EggEntry[] {
	return treePaths
		.filter(isEggPath)
		.sort((a, b) => a.localeCompare(b))
		.map((path) => ({ source: "catalyst" as const, repo: CATALYST_TEMPLATES_REPO, path }));
}

/** The default set: the manifest when the repository publishes one. */
export function resolveDefaultEntries(
	manifest: unknown,
	treePaths: readonly string[],
): EggEntry[] {
	const fromManifest = parseDefaultsManifest(manifest);
	if (fromManifest.length > 0) return fromManifest;
	return discoverCatalystDefaults(treePaths);
}

/** The repositories an entry list touches, so each tree is fetched once. */
export function reposFor(entries: readonly EggEntry[]): string[] {
	return Array.from(new Set(entries.map((entry) => entry.repo)));
}
