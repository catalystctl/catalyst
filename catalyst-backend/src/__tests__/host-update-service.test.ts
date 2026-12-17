import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_UPDATE_SOCKET,
	hostUpdateServiceAvailable,
	hostUpdateSocketPath,
	parseHostUpdateFrame,
	requestHostUpdate,
} from "../services/host-update-client.js";
import { composeUpdateUnavailableReason, performUpdate, getUpdateState } from "../services/auto-updater.js";

/**
 * Issue #437: the panel Update button must keep working without mounting
 * /var/run/docker.sock into the web-facing backend. The backend talks to a
 * host-side, socket-activated update service instead.
 */

const sockets: string[] = [];
const servers: net.Server[] = [];
const dirs: string[] = [];

async function startService(
	onRequest: (socket: net.Socket, request: string) => void,
): Promise<string> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalyst-update-sock-"));
	dirs.push(dir);
	const socketPath = path.join(dir, "update.sock");
	const server = net.createServer((socket) => {
		socket.setEncoding("utf8");
		let buffer = "";
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const index = buffer.indexOf("\n");
			if (index === -1) return;
			onRequest(socket, buffer.slice(0, index));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	sockets.push(socketPath);
	return socketPath;
}

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	for (const socketPath of sockets.splice(0)) fs.rmSync(socketPath, { force: true });
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	delete process.env.CATALYST_UPDATE_SERVICE_SOCKET;
	delete process.env.AUTO_UPDATE_FORCE_DOCKER;
	delete process.env.DOCKER_BIN;
});

describe("host update protocol", () => {
	it("defaults to the systemd socket path and honours the override", () => {
		expect(hostUpdateSocketPath({})).toBe(DEFAULT_UPDATE_SOCKET);
		expect(hostUpdateSocketPath({ CATALYST_UPDATE_SERVICE_SOCKET: "" })).toBe("");
		expect(
			hostUpdateSocketPath({ CATALYST_UPDATE_SERVICE_SOCKET: " /run/x.sock " }),
		).toBe("/run/x.sock");
	});

	it("only accepts known frames", () => {
		expect(parseHostUpdateFrame('{"status":"accepted"}')).toEqual({
			phase: "accepted",
			message: null,
			release: null,
		});
		expect(
			parseHostUpdateFrame('{"status":"failed","message":"boom"}'),
		).toMatchObject({ phase: "failed", message: "boom" });
		expect(parseHostUpdateFrame('{"status":"run-anything"}')).toBeNull();
		expect(parseHostUpdateFrame('{"status":"up-to-date","message":"latest"}')).toMatchObject({
			phase: "up-to-date",
			message: "latest",
		});
		expect(parseHostUpdateFrame('{"status":"busy"}')).toMatchObject({ phase: "busy" });
		expect(parseHostUpdateFrame('{"status":"deferred"}')).toMatchObject({ phase: "deferred" });
		expect(parseHostUpdateFrame("not json")).toBeNull();
		expect(parseHostUpdateFrame("")).toBeNull();
	});

	it("reports unavailable when no socket is mounted", async () => {
		const result = await requestHostUpdate({ socketPath: "/nonexistent/x.sock" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.state).toBe("unavailable");
			expect(result.message).toMatch(/host update service/i);
		}
		expect(hostUpdateServiceAvailable("/nonexistent/x.sock")).toBe(false);
	});

	it("sends one update request and follows the status stream", async () => {
		let request = "";
		const socketPath = await startService((socket, line) => {
			request = line;
			socket.write('{"status":"accepted"}\n');
			socket.write('{"status":"pulling","message":"pulling images"}\n');
			socket.write('{"status":"restarting","message":"recreating"}\n');
			socket.end();
		});
		const frames: string[] = [];
		const result = await requestHostUpdate({
			socketPath,
			onFrame: (frame) => frames.push(frame.phase),
		});
		expect(JSON.parse(request)).toEqual({ action: "update" });
		expect(frames).toEqual(["accepted", "pulling", "restarting"]);
		// The connection drops when the service recreates this container.
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.state).toBe("restarting");
	});

	it("reports a failure frame as a failed update", async () => {
		const socketPath = await startService((socket) => {
			socket.write('{"status":"accepted"}\n');
			socket.write('{"status":"failed","message":"pull failed"}\n');
			socket.end();
		});
		const result = await requestHostUpdate({ socketPath });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.state).toBe("failed");
			expect(result.message).toBe("pull failed");
		}
	});

	it("sends the requested level and reports an up-to-date answer", async () => {
		let request = "";
		const socketPath = await startService((socket, line) => {
			request = line;
			socket.write(
				'{"status":"up-to-date","message":"Already running the latest patch release for 1.99.x (1.99.2)"}\n',
			);
			socket.end();
		});
		const result = await requestHostUpdate({ socketPath, level: "patch" });
		expect(JSON.parse(request)).toEqual({ action: "update", level: "patch" });
		expect(result).toEqual({
			ok: true,
			state: "up-to-date",
			message: "Already running the latest patch release for 1.99.x (1.99.2)",
		});
	});

	it("reports busy and deferred frames as failures with the host message", async () => {
		for (const [frame, message] of [
			["busy", "Another update is already running"],
			["deferred", "Release 2.0.0 is a major upgrade"],
		]) {
			const socketPath = await startService((socket) => {
				socket.write(`{"status":"${frame}","message":"${message}"}\n`);
				socket.end();
			});
			const result = await requestHostUpdate({ socketPath });
			expect(result).toEqual({ ok: false, state: "failed", message });
		}
	});
});

describe("performUpdate prefers the host update service", () => {
	it("uses the service instead of the Docker socket", async () => {
		let request = "";
		const socketPath = await startService((socket, line) => {
			request = line;
			socket.write('{"status":"accepted"}\n');
			socket.write('{"status":"restarting"}\n');
			socket.end();
		});
		process.env.CATALYST_UPDATE_SERVICE_SOCKET = socketPath;
		process.env.AUTO_UPDATE_FORCE_DOCKER = "true";
		// A docker CLI that would fail if the updater tried to use it.
		process.env.DOCKER_BIN = "/tmp/catalyst-no-such-docker";
		// No docker socket at all: the service path must not need one.
		delete process.env.DOCKER_SOCKET_PATH;

		const result = await performUpdate(undefined, { targetVersion: "v1.94.0" });

		// The host resolves the release; the backend never sends one (review S6).
		expect(JSON.parse(request)).toEqual({ action: "update" });
		expect(result.success).toBe(true);
		expect(getUpdateState().state).toBe("restarting");
	});

	it("forwards the update level and handles an up-to-date host answer", async () => {
		let request = "";
		const socketPath = await startService((socket, line) => {
			request = line;
			socket.write(
				'{"status":"up-to-date","message":"Already running the latest patch release for 1.99.x (1.99.2)"}\n',
			);
			socket.end();
		});
		process.env.CATALYST_UPDATE_SERVICE_SOCKET = socketPath;
		delete process.env.DOCKER_SOCKET_PATH;

		const result = await performUpdate(undefined, {
			targetVersion: "v1.99.3",
			level: "patch",
		});

		expect(JSON.parse(request)).toEqual({ action: "update", level: "patch" });
		expect(result).toMatchObject({ success: true, started: false });
		expect(getUpdateState().state).toBe("idle");
	});

	it("does not fall back to the Docker socket when the service is broken", async () => {
		const socketPath = await startService((socket) => {
			socket.write('{"status":"failed","message":"update.sh missing"}\n');
			socket.end();
		});
		process.env.CATALYST_UPDATE_SERVICE_SOCKET = socketPath;
		process.env.AUTO_UPDATE_FORCE_DOCKER = "true";
		process.env.DOCKER_SOCKET_PATH = "/tmp/catalyst-fake-host-update.sock";
		fs.writeFileSync(process.env.DOCKER_SOCKET_PATH, "");

		const result = await performUpdate(undefined, { targetVersion: "v1.94.0" });
		fs.rmSync(process.env.DOCKER_SOCKET_PATH, { force: true });
		delete process.env.DOCKER_SOCKET_PATH;
		expect(result.success).toBe(false);
		expect(result.message).toBe("update.sh missing");
		expect(getUpdateState().state).toBe("failed");
	});

	it("explains the host service when neither socket is mounted", () => {
		const reason = composeUpdateUnavailableReason("/nonexistent/docker.sock");
		expect(reason).toMatch(/host update service/i);
		expect(reason).toMatch(/without the Docker socket/i);
	});
});
