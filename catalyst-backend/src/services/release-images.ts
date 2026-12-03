/**
 * Image references for a panel self-update of a digest-pinned installation.
 *
 * `install.sh` records a versioned install's release by writing the release
 * manifest's immutable image references into `.env`:
 *
 *   CATALYST_BACKEND_IMAGE=ghcr.io/catalystctl/catalyst-backend@sha256:…
 *   CATALYST_FRONTEND_IMAGE=ghcr.io/catalystctl/catalyst-frontend@sha256:…
 *   CATALYST_INSTALL_VERSION=v1.93.7
 *
 * `docker-compose.yml` interpolates those into the backend/frontend `image:`
 * keys, so a plain `docker compose pull` on such an installation re-pulls the
 * INSTALLED release, not the one the Update button asked for (issue #423).
 * The updater therefore has to resolve the requested release's manifest and
 * hand its digests to Compose; this module does the reading, resolution and
 * validation, with no process spawning so it stays unit-testable.
 */
import fs from "fs";
import path from "path";
import fetch from "node-fetch";

export const RELEASE_MANIFEST_NAME = "install-manifest.json";
const RELEASE_REPO = "catalystctl/catalyst";

/** Keys `install.sh` and `update.sh` use for the panel images. */
export const BACKEND_IMAGE_KEY = "CATALYST_BACKEND_IMAGE";
export const FRONTEND_IMAGE_KEY = "CATALYST_FRONTEND_IMAGE";
export const INSTALL_VERSION_KEY = "CATALYST_INSTALL_VERSION";

export interface PinnedImageRefs {
	backendRef: string;
	frontendRef: string;
	/** Release tag the refs belong to (`v1.94.0`), when known. */
	version: string | null;
}

/** True for an immutable reference: `repository@sha256:<64 hex>`. */
export function isDigestImageRef(value: unknown): value is string {
	return typeof value === "string" && /^[^\s@]+@sha256:[0-9a-f]{64}$/.test(value);
}

/** Read one `KEY=value` pair from an env file; null when absent. */
export function readEnvValue(file: string, key: string): string | null {
	try {
		const content = fs.readFileSync(file, "utf-8");
		const line = content
			.split(/\r?\n/)
			.find((entry) => entry.startsWith(`${key}=`));
		if (!line) return null;
		return line.slice(key.length + 1).trim();
	} catch {
		return null;
	}
}

/**
 * Image pins recorded in the project's `.env`. Both must be digests: a tag or
 * an empty value means the installation follows `:latest` (branch install) and
 * a plain `compose pull` already fetches the newest images.
 */
export function readEnvImagePins(envFile: string): PinnedImageRefs | null {
	const backendRef = readEnvValue(envFile, BACKEND_IMAGE_KEY);
	const frontendRef = readEnvValue(envFile, FRONTEND_IMAGE_KEY);
	if (!isDigestImageRef(backendRef) || !isDigestImageRef(frontendRef)) return null;
	return {
		backendRef,
		frontendRef,
		version: readEnvValue(envFile, INSTALL_VERSION_KEY) || null,
	};
}

/** Read `key: "value"` pairs from the flat release manifest (no jq/JSON deps). */
export function readManifestFields(content: string): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const line of content.split(/\r?\n/)) {
		const match = line.match(/^\s*"([A-Za-z0-9_]+)"\s*:\s*"([^"]*)"/);
		if (match) fields[match[1]] = match[2];
	}
	return fields;
}

/** Image pins recorded next to the stack by `install.sh`/`update.sh`. */
export function readInstallManifestPins(composeDir: string): PinnedImageRefs | null {
	const file = path.join(composeDir, RELEASE_MANIFEST_NAME);
	let content: string;
	try {
		content = fs.readFileSync(file, "utf-8");
	} catch {
		return null;
	}
	const fields = readManifestFields(content);
	if (!isDigestImageRef(fields.backend_ref) || !isDigestImageRef(fields.frontend_ref)) {
		return null;
	}
	return {
		backendRef: fields.backend_ref,
		frontendRef: fields.frontend_ref,
		version: fields.tag || fields.version || null,
	};
}

/**
 * The image pins this installation is running on, or null when it follows the
 * branch images. `.env` is authoritative (Compose reads it); the manifest next
 * to the stack is the fallback for a project whose `.env` predates the pins.
 */
export function detectPinnedInstallation(composeDir: string): PinnedImageRefs | null {
	const envPins = readEnvImagePins(path.join(composeDir, ".env"));
	if (envPins) return envPins;
	const manifestPins = readInstallManifestPins(composeDir);
	if (manifestPins) {
		const envVersion = readEnvValue(path.join(composeDir, ".env"), INSTALL_VERSION_KEY);
		return { ...manifestPins, version: envVersion || manifestPins.version };
	}
	return null;
}

/** Normalize a release version to the tag form the manifest URL uses. */
export function releaseTag(version: string): string {
	const trimmed = version.trim();
	return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`;
}

export function releaseManifestUrl(version: string, repo = RELEASE_REPO): string {
	return `https://github.com/${repo}/releases/download/${releaseTag(version)}/${RELEASE_MANIFEST_NAME}`;
}

/**
 * Resolve the immutable image references for a release.
 *
 * Returns a typed failure instead of throwing so the updater can report the
 * operator action (update from the host) rather than a network error.
 */
export async function resolveReleaseImagePins(
	version: string,
	options: {
		repo?: string;
		timeoutMs?: number;
		fetchImpl?: typeof fetch;
	} = {},
): Promise<
	| { ok: true; refs: PinnedImageRefs }
	| { ok: false; reason: "manifest_missing" | "manifest_invalid"; detail: string }
> {
	const url = releaseManifestUrl(version, options.repo);
	const fetchImpl = options.fetchImpl ?? fetch;
	let body: string;
	try {
		const response = await fetchImpl(url, {
			signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
		});
		if (!response.ok) {
			return {
				ok: false,
				reason: "manifest_missing",
				detail: `release manifest for ${releaseTag(version)} is not published (HTTP ${response.status})`,
			};
		}
		body = await response.text();
	} catch (error) {
		return {
			ok: false,
			reason: "manifest_missing",
			detail: error instanceof Error ? error.message : "release manifest could not be downloaded",
		};
	}

	const fields = readManifestFields(body);
	const tag = fields.tag;
	if (tag && releaseTag(tag) !== releaseTag(version)) {
		return {
			ok: false,
			reason: "manifest_invalid",
			detail: `release manifest is for ${tag}, not ${releaseTag(version)}`,
		};
	}
	if (!isDigestImageRef(fields.backend_ref) || !isDigestImageRef(fields.frontend_ref)) {
		return {
			ok: false,
			reason: "manifest_invalid",
			detail: "release manifest does not pin the backend/frontend images by digest",
		};
	}
	return {
		ok: true,
		refs: {
			backendRef: fields.backend_ref,
			frontendRef: fields.frontend_ref,
			version: tag || releaseTag(version),
		},
	};
}

/** Compose interpolation overrides for a pinned release (highest precedence). */
export function imagePinEnv(refs: PinnedImageRefs): Record<string, string> {
	return {
		[BACKEND_IMAGE_KEY]: refs.backendRef,
		[FRONTEND_IMAGE_KEY]: refs.frontendRef,
	};
}

/**
 * POSIX-sh script that rewrites the image pins in the project's `.env`.
 *
 * It runs inside a disposable helper container (which has the compose
 * directory mounted writable) because the backend's own mount of that
 * directory is read-only — the web-facing panel must not be able to rewrite
 * its own stack files. Persisting the pins keeps a later host-side
 * `compose up -d` on the release the panel just installed instead of silently
 * reverting to the previous digests. Every value is validated before it is
 * interpolated, and the rewrite is a single atomic rename.
 */
export function buildPinPersistScript(refs: PinnedImageRefs, envFile = ".env"): string {
	if (!isDigestImageRef(refs.backendRef) || !isDigestImageRef(refs.frontendRef)) {
		throw new Error("refusing to persist a mutable image reference");
	}
	const lines = [
		`${BACKEND_IMAGE_KEY}=${refs.backendRef}`,
		`${FRONTEND_IMAGE_KEY}=${refs.frontendRef}`,
	];
	if (refs.version && /^v?\d+\.\d+\.\d+$/.test(refs.version)) {
		lines.push(`${INSTALL_VERSION_KEY}=${refs.version}`);
	}
	const quoted = lines.map((line) => `'${line}'`).join(" ");
	return [
		"set -e",
		`tmp=${envFile}.catalyst-new`,
		`{ grep -v -E '^(${BACKEND_IMAGE_KEY}|${FRONTEND_IMAGE_KEY}|${INSTALL_VERSION_KEY})=' ${envFile} || true; } > "$tmp"`,
		`printf '%s\\n' ${quoted} >> "$tmp"`,
		`mv "$tmp" ${envFile}`,
		`chmod 600 ${envFile} 2>/dev/null || true`,
	].join("; ");
}
