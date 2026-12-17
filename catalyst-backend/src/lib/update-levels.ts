/**
 * Release target selection for panel updates.
 *
 * A manual panel update can ask for one of three levels:
 *   patch — newest stable release on the same major.minor line
 *   minor — newest stable release on the same major line (includes patches)
 *   major — newest stable release overall (may cross a major boundary)
 *
 * GitHub returns releases newest-first, including drafts and prereleases; only
 * published stable releases with a semver tag are offered, and a target must be
 * strictly newer than the running version (there is no downgrade path).
 */

export type UpdateLevel = "patch" | "minor" | "major";

export interface UpdateTargets {
	patch: string | null;
	minor: string | null;
	major: string | null;
}

interface ParsedRelease {
	tag: string;
	version: string;
	parts: [number, number, number];
}

function parseParts(version: string): [number, number, number] | null {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
	if (!m) return null;
	return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Parse a release tag like `v1.98.2` (or `1.98.2`); null for non-semver tags. */
export function parseReleaseTag(tag: unknown): ParsedRelease | null {
	if (typeof tag !== "string") return null;
	const trimmed = tag.trim();
	const parts = parseParts(trimmed);
	if (!parts) return null;
	return { tag: trimmed, version: `${parts[0]}.${parts[1]}.${parts[2]}`, parts };
}

export function compareReleaseParts(
	a: [number, number, number],
	b: [number, number, number],
): number {
	for (let i = 0; i < 3; i++) {
		if (a[i] > b[i]) return 1;
		if (a[i] < b[i]) return -1;
	}
	return 0;
}

export function emptyUpdateTargets(): UpdateTargets {
	return { patch: null, minor: null, major: null };
}

/**
 * Pick the newest stable release overall (the `latestVersion` the panel has
 * always shown) and the best target for each update level. Targets are the
 * release tag strings GitHub returned; null when no strictly newer release
 * exists at that level.
 */
export function computeReleaseTargets(
	currentVersion: string,
	releases: unknown,
): { latestVersion: string | null; targets: UpdateTargets } {
	const targets = emptyUpdateTargets();
	const list = Array.isArray(releases) ? releases : [];
	const currentParts = parseParts(currentVersion);
	let latest: ParsedRelease | null = null;
	const candidates: ParsedRelease[] = [];

	for (const raw of list) {
		if (!raw || typeof raw !== "object") continue;
		const record = raw as Record<string, unknown>;
		if (record.draft === true || record.prerelease === true) continue;
		const parsed = parseReleaseTag(record.tag_name);
		if (!parsed) continue;
		candidates.push(parsed);
		if (!latest || compareReleaseParts(parsed.parts, latest.parts) > 0) {
			latest = parsed;
		}
	}

	if (currentParts) {
		let bestPatch: ParsedRelease | null = null;
		let bestMinor: ParsedRelease | null = null;
		let bestMajor: ParsedRelease | null = null;
		for (const c of candidates) {
			if (compareReleaseParts(c.parts, currentParts) <= 0) continue;
			if (!bestMajor || compareReleaseParts(c.parts, bestMajor.parts) > 0) bestMajor = c;
			if (c.parts[0] !== currentParts[0]) continue;
			if (!bestMinor || compareReleaseParts(c.parts, bestMinor.parts) > 0) bestMinor = c;
			if (c.parts[1] !== currentParts[1]) continue;
			if (!bestPatch || compareReleaseParts(c.parts, bestPatch.parts) > 0) bestPatch = c;
		}
		targets.patch = bestPatch?.tag ?? null;
		targets.minor = bestMinor?.tag ?? null;
		targets.major = bestMajor?.tag ?? null;
	}

	return { latestVersion: latest?.tag ?? null, targets };
}
