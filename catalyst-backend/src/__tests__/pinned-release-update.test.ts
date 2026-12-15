import { execFileSync } from "node:child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
	BACKEND_IMAGE_KEY,
	FRONTEND_IMAGE_KEY,
	INSTALL_VERSION_KEY,
	buildPinPersistScript,
	detectPinnedInstallation,
	imagePinEnv,
	isDigestImageRef,
	readEnvImagePins,
	readInstallManifestPins,
	readManifestFields,
	releaseManifestUrl,
	releaseTag,
	resolveReleaseImagePins,
} from "../services/release-images.js";
import { buildComposeHelperArgs, resolveComposeContext } from "../services/auto-updater.js";

/**
 * Issue #423: the installer pins the panel images by digest in `.env`, and
 * Compose interpolates those values into the `image:` keys. `docker compose
 * pull` therefore re-pulled the INSTALLED release, so the Update button
 * recorded release B but never fetched B's images.
 */

const BACKEND_A = `ghcr.io/catalystctl/catalyst-backend@sha256:${"a".repeat(64)}`;
const FRONTEND_A = `ghcr.io/catalystctl/catalyst-frontend@sha256:${"b".repeat(64)}`;
const BACKEND_B = `ghcr.io/catalystctl/catalyst-backend@sha256:${"c".repeat(64)}`;
const FRONTEND_B = `ghcr.io/catalystctl/catalyst-frontend@sha256:${"d".repeat(64)}`;

const MANIFEST_B = `{
  "schema_version": 1,
  "version": "1.94.0",
  "tag": "v1.94.0",
  "github_repository": "catalystctl/catalyst",
  "stack_ref": "v1.94.0",
  "backend_ref": "${BACKEND_B}",
  "frontend_ref": "${FRONTEND_B}"
}`;

const tempDirs: string[] = [];

function makeProject(env: string | null, manifest?: string) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalyst-pins-"));
	tempDirs.push(dir);
	if (env !== null) fs.writeFileSync(path.join(dir, ".env"), env);
	if (manifest !== undefined) {
		fs.writeFileSync(path.join(dir, "install-manifest.json"), manifest);
	}
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("pinned installation detection", () => {
	it("recognizes the digests install.sh writes", () => {
		const dir = makeProject(
			[
				"PUBLIC_URL=http://localhost:8080",
				`${BACKEND_IMAGE_KEY}=${BACKEND_A}`,
				`${FRONTEND_IMAGE_KEY}=${FRONTEND_A}`,
				`${INSTALL_VERSION_KEY}=v1.93.7`,
			].join("\n"),
		);
		expect(detectPinnedInstallation(dir)).toEqual({
			backendRef: BACKEND_A,
			frontendRef: FRONTEND_A,
			version: "v1.93.7",
		});
	});

	it("treats a branch install (empty pins) as unpinned", () => {
		const dir = makeProject(
			[`${BACKEND_IMAGE_KEY}=`, `${FRONTEND_IMAGE_KEY}=`, `${INSTALL_VERSION_KEY}=`].join("\n"),
		);
		expect(detectPinnedInstallation(dir)).toBeNull();
		expect(readEnvImagePins(path.join(dir, ".env"))).toBeNull();
	});

	it("rejects a mutable tag pin (only digests are immutable)", () => {
		expect(isDigestImageRef("ghcr.io/catalystctl/catalyst-backend:v1.94.0")).toBe(false);
		expect(isDigestImageRef(BACKEND_A)).toBe(true);
		const dir = makeProject(
			[
				`${BACKEND_IMAGE_KEY}=ghcr.io/catalystctl/catalyst-backend:latest`,
				`${FRONTEND_IMAGE_KEY}=${FRONTEND_A}`,
			].join("\n"),
		);
		expect(detectPinnedInstallation(dir)).toBeNull();
	});

	it("falls back to the manifest next to the stack when .env has no pins", () => {
		const dir = makeProject("PUBLIC_URL=http://localhost:8080\n", MANIFEST_B);
		expect(readInstallManifestPins(dir)).toEqual({
			backendRef: BACKEND_B,
			frontendRef: FRONTEND_B,
			version: "v1.94.0",
		});
		expect(detectPinnedInstallation(dir)?.backendRef).toBe(BACKEND_B);
	});

	it("reports nothing when neither .env nor the manifest pins digests", () => {
		const dir = makeProject("PUBLIC_URL=http://localhost:8080\n");
		expect(detectPinnedInstallation(dir)).toBeNull();
	});
});

describe("release manifest resolution", () => {
	it("normalizes release tags and builds the manifest URL", () => {
		expect(releaseTag("1.94.0")).toBe("v1.94.0");
		expect(releaseTag("v1.94.0")).toBe("v1.94.0");
		expect(releaseManifestUrl("1.94.0")).toBe(
			"https://github.com/catalystctl/catalyst/releases/download/v1.94.0/install-manifest.json",
		);
	});

	it("parses the flat manifest shape", () => {
		expect(readManifestFields(MANIFEST_B)).toMatchObject({
			tag: "v1.94.0",
			backend_ref: BACKEND_B,
			frontend_ref: FRONTEND_B,
		});
	});

	it("resolves the requested release's digests, not the installed ones", async () => {
		const result = await resolveReleaseImagePins("v1.94.0", {
			fetchImpl: (async () => ({ ok: true, status: 200, text: async () => MANIFEST_B })) as any,
		});
		expect(result).toEqual({
			ok: true,
			refs: { backendRef: BACKEND_B, frontendRef: FRONTEND_B, version: "v1.94.0" },
		});
	});

	it("fails with an actionable reason when the manifest is missing", async () => {
		const result = await resolveReleaseImagePins("v1.94.0", {
			fetchImpl: (async () => ({ ok: false, status: 404, text: async () => "" })) as any,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toBe("manifest_missing");
			expect(result.detail).toContain("HTTP 404");
		}
	});

	it("rejects a manifest for another release or with mutable refs", async () => {
		const otherTag = MANIFEST_B.replace('"tag": "v1.94.0"', '"tag": "v1.95.0"');
		const wrongTag = await resolveReleaseImagePins("v1.94.0", {
			fetchImpl: (async () => ({ ok: true, status: 200, text: async () => otherTag })) as any,
		});
		expect(wrongTag.ok).toBe(false);
		if (!wrongTag.ok) expect(wrongTag.reason).toBe("manifest_invalid");

		const mutable = MANIFEST_B.replace(BACKEND_B, "ghcr.io/catalystctl/catalyst-backend:latest");
		const badRef = await resolveReleaseImagePins("v1.94.0", {
			fetchImpl: (async () => ({ ok: true, status: 200, text: async () => mutable })) as any,
		});
		expect(badRef.ok).toBe(false);
		if (!badRef.ok) expect(badRef.reason).toBe("manifest_invalid");
	});
});

describe("compose helper receives the requested release's images", () => {
	it("passes the resolved digests as Compose interpolation overrides", () => {
		const dir = makeProject(null);
		fs.writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = path.join(dir, "docker-compose.yml");
		const context = resolveComposeContext({ labels: null })!;
		delete process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH;

		const env = imagePinEnv({ backendRef: BACKEND_B, frontendRef: FRONTEND_B, version: "v1.94.0" });
		expect(env).toEqual({
			[BACKEND_IMAGE_KEY]: BACKEND_B,
			[FRONTEND_IMAGE_KEY]: FRONTEND_B,
		});

		const pullArgs = buildComposeHelperArgs(context, ["pull"], { env });
		const upArgs = buildComposeHelperArgs(context, ["up", "-d"], { detached: true, env });
		for (const args of [pullArgs, upArgs]) {
			expect(args).toContain(`${BACKEND_IMAGE_KEY}=${BACKEND_B}`);
			expect(args).toContain(`${FRONTEND_IMAGE_KEY}=${FRONTEND_B}`);
			// -e goes to `docker run`, i.e. before the image name.
			expect(args.indexOf("-e")).toBeLessThan(args.indexOf("docker:cli"));
		}
		expect(pullArgs[pullArgs.length - 1]).toBe("pull");
		expect(upArgs.slice(-2)).toEqual(["up", "-d"]);
	});

	it("adds no overrides for an unpinned installation", () => {
		const dir = makeProject(null);
		fs.writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
		const context = resolveComposeContext({ labels: null })!;
		const args = buildComposeHelperArgs(context, ["pull"], { env: {} });
		expect(args).not.toContain("-e");
	});
});

describe("pin persistence script", () => {
	it("rewrites only the pin keys and keeps the rest of .env", () => {
		const dir = makeProject(
			[
				"PUBLIC_URL=http://localhost:8080",
				`${BACKEND_IMAGE_KEY}=${BACKEND_A}`,
				"UNRELATED=keep-me",
				`${FRONTEND_IMAGE_KEY}=${FRONTEND_A}`,
				`${INSTALL_VERSION_KEY}=v1.93.7`,
			].join("\n"),
		);
		const script = buildPinPersistScript({
			backendRef: BACKEND_B,
			frontendRef: FRONTEND_B,
			version: "v1.94.0",
		});
		execFileSync("sh", ["-c", script], { cwd: dir });
		const env = fs.readFileSync(path.join(dir, ".env"), "utf-8");
		expect(env).toContain(`PUBLIC_URL=http://localhost:8080`);
		expect(env).toContain("UNRELATED=keep-me");
		expect(env).toContain(`${BACKEND_IMAGE_KEY}=${BACKEND_B}`);
		expect(env).toContain(`${FRONTEND_IMAGE_KEY}=${FRONTEND_B}`);
		expect(env).toContain(`${INSTALL_VERSION_KEY}=v1.94.0`);
		expect(env).not.toContain(BACKEND_A);
		expect(env).not.toContain(FRONTEND_A);
		expect(env.match(new RegExp(`^${BACKEND_IMAGE_KEY}=`, "gm"))).toHaveLength(1);
	});

	it("refuses to persist a mutable reference", () => {
		expect(() =>
			buildPinPersistScript({
				backendRef: "ghcr.io/catalystctl/catalyst-backend:latest",
				frontendRef: FRONTEND_B,
				version: "v1.94.0",
			}),
		).toThrow(/mutable image reference/);
	});

	it("omits the version line when the release tag is not a plain version", () => {
		const script = buildPinPersistScript({
			backendRef: BACKEND_B,
			frontendRef: FRONTEND_B,
			version: "main",
		});
		expect(script).not.toContain(`${INSTALL_VERSION_KEY}=main`);
	});
});
