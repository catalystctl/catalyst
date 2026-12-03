import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildComposeHelperArgs,
	composeFileListFromOverride,
	composeFilesFromLabels,
	composePathFromLabels,
	formatDockerUpdateError,
	getComposePath,
	getUpdateState,
	performUpdate,
	resolveComposeContext,
} from "../services/auto-updater";

const originalEnv = {
	compose: process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH,
	force: process.env.AUTO_UPDATE_FORCE_DOCKER,
	docker: process.env.DOCKER_BIN,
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

	it("splits a comma-separated override and drops files that do not exist", () => {
		const { dir, files } = makeProject();
		const missing = path.join(dir, "docker-compose.missing.yml");
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH = `${files[0]},${missing},${files[2]}`;

		expect(composeFileListFromOverride(` ${files[0]} , ${files[2]} , `)).toEqual([
			files[0],
			files[2],
		]);
		expect(composeFileListFromOverride(undefined)).toEqual([]);
		expect(resolveComposeContext({ labels: null })!.composeFiles).toEqual([
			files[0],
			files[2],
		]);
		fs.rmSync(dir, { recursive: true, force: true });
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
