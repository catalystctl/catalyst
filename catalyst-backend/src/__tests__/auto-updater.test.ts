import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildComposeHelperArgs,
	composeContextError,
	composeFileListFromOverride,
	composeFilesFromLabels,
	composePathFromLabels,
	formatDockerUpdateError,
	getComposePath,
	getUpdateState,
	performUpdate,
	resolveComposeContext,
} from "../services/auto-updater.js";

const originalEnv = {
	compose: process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH,
	force: process.env.AUTO_UPDATE_FORCE_DOCKER,
	docker: process.env.DOCKER_BIN,
	dockerSocket: process.env.DOCKER_SOCKET_PATH,
	updateSocket: process.env.CATALYST_UPDATE_SERVICE_SOCKET,
};

afterEach(() => {
	if (originalEnv.compose === undefined) {
		delete process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH;
	} else {
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = originalEnv.compose;
	}
	if (originalEnv.force === undefined) {
		delete process.env.AUTO_UPDATE_FORCE_DOCKER;
	} else {
		process.env.AUTO_UPDATE_FORCE_DOCKER = originalEnv.force;
	}
	if (originalEnv.docker === undefined) {
		delete process.env.DOCKER_BIN;
	} else {
		process.env.DOCKER_BIN = originalEnv.docker;
	}
	if (originalEnv.dockerSocket === undefined) {
		delete process.env.DOCKER_SOCKET_PATH;
	} else {
		process.env.DOCKER_SOCKET_PATH = originalEnv.dockerSocket;
	}
	if (originalEnv.updateSocket === undefined) {
		delete process.env.CATALYST_UPDATE_SERVICE_SOCKET;
	} else {
		process.env.CATALYST_UPDATE_SERVICE_SOCKET = originalEnv.updateSocket;
	}
});

describe("formatDockerUpdateError", () => {
	it("maps spawn ENOENT to a docker CLI missing message", () => {
		const error = Object.assign(new Error("spawn docker ENOENT"), {
			code: "ENOENT",
		});
		expect(formatDockerUpdateError(error)).toMatch(/docker CLI is not available/);
	});

	it("keeps a generic docker error message", () => {
		expect(formatDockerUpdateError(new Error("permission denied"))).toBe(
			"permission denied",
		);
	});
});

describe("composePathFromLabels", () => {
	it("prefers the first compose config file label", () => {
		expect(
			composePathFromLabels({
				"com.docker.compose.project.config_files":
					"/root/catalyst-docker/docker-compose.yml,/root/catalyst-docker/docker-compose.overlay.yml",
				"com.docker.compose.project.working_dir": "/root/catalyst-docker",
			}),
		).toBe("/root/catalyst-docker/docker-compose.yml");
		expect(
			composeFilesFromLabels({
				"com.docker.compose.project.config_files":
					"/root/catalyst-docker/docker-compose.yml,/root/catalyst-docker/docker-compose.overlay.yml",
			}),
		).toEqual([
			"/root/catalyst-docker/docker-compose.yml",
			"/root/catalyst-docker/docker-compose.overlay.yml",
		]);
	});

	it("falls back to working_dir/docker-compose.yml", () => {
		expect(
			composePathFromLabels({
				"com.docker.compose.project.working_dir": "/opt/catalyst-docker",
			}),
		).toBe("/opt/catalyst-docker/docker-compose.yml");
	});

	it("returns null when compose labels are missing", () => {
		expect(composePathFromLabels({})).toBeNull();
	});
});

describe("getComposePath", () => {
	it("uses AUTO_UPDATE_DOCKER_COMPOSE_PATH when the file exists", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalyst-compose-"));
		const compose = path.join(dir, "docker-compose.yml");
		fs.writeFileSync(compose, "services: {}\n");
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = compose;
		// labels: null keeps the test off the docker CLI: the resolver would
		// otherwise prefer the running project's labels (see #382 below).
		expect(getComposePath({ labels: null })).toBe(compose);
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

describe("compose context resolution (#382)", () => {
	/** A deployed project: base + TLS + self-update overlay in one directory. */
	function makeProject() {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalyst-project-"));
		const files = [
			path.join(dir, "docker-compose.yml"),
			path.join(dir, "docker-compose.caddy.yml"),
			path.join(dir, "docker-compose.auto-update.yml"),
		];
		for (const file of files) fs.writeFileSync(file, "services: {}\n");
		const labels = {
			"com.docker.compose.project": "catalyst",
			"com.docker.compose.project.working_dir": dir,
			"com.docker.compose.project.config_files": files.join(","),
		};
		return { dir, files, labels };
	}

	it("uses the active project's overlays instead of the installer's base path", () => {
		const { dir, files, labels } = makeProject();
		// install.sh writes the base file only.
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = files[0];

		const context = resolveComposeContext({ labels });
		expect(context).not.toBeNull();
		expect(context!.composeFiles).toEqual(files);
		expect(context!.composePath).toBe(files[0]);
		expect(context!.composeDir).toBe(dir);
		expect(context!.projectName).toBe("catalyst");
		// The labels-based resolution is untouched: every configured file exists.
		expect(context!.missingFiles).toEqual([]);
		expect(composeContextError(context)).toBeNull();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("keeps the label order for both pull and apply", () => {
		const { dir, files, labels } = makeProject();
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = files[0];
		const context = resolveComposeContext({ labels })!;

		const pull = buildComposeHelperArgs(context, ["pull"]);
		const apply = buildComposeHelperArgs(context, ["up", "-d"], { detached: true });

		for (const argv of [pull, apply]) {
			const fileFlags = argv.flatMap((arg, i) => (arg === "-f" ? [argv[i + 1]] : []));
			expect(fileFlags).toEqual(files);
			expect(argv.join(" ")).toContain(`--project-directory ${dir}`);
			expect(argv.join(" ")).toContain("--project-name catalyst");
		}
		expect(apply).toContain("catalyst-apply-update");
		expect(apply).toContain("-d");
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("treats an explicit multi-file override as an ordered list", () => {
		const { dir, files } = makeProject();
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = files.join(",");

		const context = resolveComposeContext({ labels: null });
		expect(context!.composeFiles).toEqual(files);
		expect(context!.composeDir).toBe(dir);
		// No labels means no known project name; compose derives it from the dir.
		expect(context!.projectName).toBeNull();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("falls back to the single installer path when no labels are available", () => {
		const { dir, files } = makeProject();
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = files[0];

		const context = resolveComposeContext({ labels: null });
		expect(context!.composeFiles).toEqual([files[0]]);
		expect(context!.composeDir).toBe(dir);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("keeps the visible files and records a configured file that is missing", () => {
		const { dir, files } = makeProject();
		const missing = path.join(dir, "docker-compose.missing.yml");
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = `${files[0]},${missing},${files[2]}`;

		expect(composeFileListFromOverride(` ${files[0]} , ${files[2]} , `)).toEqual([
			files[0],
			files[2],
		]);
		expect(composeFileListFromOverride(undefined)).toEqual([]);

		const context = resolveComposeContext({ labels: null })!;
		// Order is preserved for what the backend can see (#382/#423)…
		expect(context.composeFiles).toEqual([files[0], files[2]]);
		// …and the entry it cannot see is reported instead of silently dropped.
		expect(context.missingFiles).toEqual([missing]);
		expect(composeContextError(context)).toContain(missing);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("reports a configured overlay the backend cannot see (#454)", () => {
		const { dir, files } = makeProject();
		// Configured base,overlay — only the base is visible to this process.
		const overlay = path.join(dir, "docker-compose.hardening.yml");
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = `${files[0]},${overlay}`;

		const context = resolveComposeContext({ labels: null })!;
		// Only the base survives in the `-f` list…
		expect(context.composeFiles).toEqual([files[0]]);
		// …so the overlay is reported rather than dropped without a trace.
		expect(context.missingFiles).toEqual([overlay]);

		const error = composeContextError(context);
		expect(error).toMatch(/Update aborted/);
		expect(error).toContain(overlay);
		expect(error).toMatch(/AUTO_UPDATE_DOCKER_COMPOSE_PATH/);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("deduplicates a missing entry that is configured twice", () => {
		const { dir, files } = makeProject();
		const overlay = path.join(dir, "docker-compose.hardening.yml");
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = `${files[0]},${overlay},${overlay}`;

		const context = resolveComposeContext({ labels: null })!;
		expect(context.missingFiles).toEqual([overlay]);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("accepts a configured list whose files are all present", () => {
		const { dir, files } = makeProject();
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = files.join(",");

		const context = resolveComposeContext({ labels: null })!;
		expect(context.composeFiles).toEqual(files);
		expect(context.missingFiles).toEqual([]);
		expect(composeContextError(context)).toBeNull();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("keeps the empty-config fallback usable", () => {
		delete process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH;

		const context = resolveComposeContext({ labels: null });
		// Whatever the image-baked defaults resolve to (or nothing at all), an
		// unconfigured deployment is never refused for a missing overlay.
		expect(composeContextError(context)).toBeNull();
		if (context) expect(context.missingFiles).toEqual([]);
	});
});

describe("performUpdate", () => {
	it("fails when docker cannot run a compose update", async () => {
		process.env.AUTO_UPDATE_FORCE_DOCKER = "true";
		delete process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH;
		process.env.DOCKER_BIN = "/tmp/catalyst-no-such-docker";
		// Stand in a socket so this exercises the CLI-failure path rather than
		// the no-socket gate covered below.
		process.env.DOCKER_SOCKET_PATH = "/tmp/catalyst-fake.sock";
		fs.writeFileSync(process.env.DOCKER_SOCKET_PATH, "");
		const result = await performUpdate();
		fs.rmSync(process.env.DOCKER_SOCKET_PATH, { force: true });
		delete process.env.DOCKER_SOCKET_PATH;
		expect(result.success).toBe(false);
		expect(result.message).toMatch(
			/Could not find docker-compose.yml|docker CLI is not available|not found/,
		);
	});

	it("refuses to update when the engine socket is not mounted (audit S1-7)", async () => {
		process.env.AUTO_UPDATE_FORCE_DOCKER = "true";
		process.env.DOCKER_SOCKET_PATH = "/nonexistent/catalyst/docker.sock";
		const result = await performUpdate();
		delete process.env.DOCKER_SOCKET_PATH;
		expect(result.success).toBe(false);
		// The message explains the deployment posture, not a docker failure,
		// and points at the socket-free host update service (#437).
		expect(result.message).toMatch(/host update service/i);
		expect(result.message).toMatch(/default/i);
		expect(getUpdateState().state).toBe("failed");
	});

	it("aborts when a configured compose overlay is not visible (#454)", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalyst-missing-"));
		const base = path.join(dir, "docker-compose.yml");
		const overlay = path.join(dir, "docker-compose.hardening.yml");
		fs.writeFileSync(base, "services: {}\n");
		// The overlay is configured but never mounted into this process.

		process.env.AUTO_UPDATE_FORCE_DOCKER = "true";
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = `${base},${overlay}`;
		// Keep the resolver off the docker CLI and off the host update service.
		process.env.DOCKER_BIN = "/tmp/catalyst-no-such-docker";
		process.env.CATALYST_UPDATE_SERVICE_SOCKET = "";
		process.env.DOCKER_SOCKET_PATH = path.join(dir, "fake.sock");
		fs.writeFileSync(process.env.DOCKER_SOCKET_PATH, "");

		const result = await performUpdate();
		fs.rmSync(dir, { recursive: true, force: true });

		expect(result.success).toBe(false);
		expect(result.message).toMatch(/Update aborted/);
		expect(result.message).toContain(overlay);
		expect(result.message).toMatch(/AUTO_UPDATE_DOCKER_COMPOSE_PATH/);
		const state = getUpdateState();
		expect(state.state).toBe("failed");
		expect(state.logs.join("\n")).toContain(overlay);
	});
});

describe("update state machine", () => {
	it("reports failed with the error message when a direct-mode update is attempted", async () => {
		delete process.env.AUTO_UPDATE_FORCE_DOCKER;
		process.env.AUTO_UPDATE_FORCE_DOCKER = "false";
		// Direct mode (isDocker() false in test env) always fails with guidance.
		const result = await performUpdate();
		expect(result.success).toBe(false);
		const state = getUpdateState();
		expect(state.state).toBe("failed");
		expect(state.message).toMatch(/manual/i);
		expect(state.updatedAt).toBeTruthy();
	});
});
