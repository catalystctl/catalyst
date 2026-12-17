import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
	invalidateUpdateCapability,
	requestHostUpdateStatus,
	resolveUpdateCapability,
	sanitizeHostState,
} from "../services/update-capability.js";

const servers: net.Server[] = [];
const dirs: string[] = [];

afterEach(() => {
	invalidateUpdateCapability();
	for (const s of servers.splice(0)) s.close();
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function fakeHost(mode: string): Promise<string> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cap-"));
	dirs.push(dir);
	const socketPath = path.join(dir, "update.sock");
	const server = net.createServer((socket) => {
		socket.once("data", (chunk) => {
			if (chunk.toString().trim() === '{"action":"status"}') {
				socket.end(
					`${JSON.stringify({ status: "state", mode, lastRun: { status: "completed", targetVersion: "1.97.2" } })}\n`,
				);
			} else socket.end();
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	return socketPath;
}

const noDocker = { DOCKER_SOCKET_PATH: "/nonexistent/docker.sock" };

describe("resolveUpdateCapability", () => {
	it("reports host-both with a trigger when the socket answers both", async () => {
		const sock = await fakeHost("both");
		const cap = await resolveUpdateCapability(
			{ ...noDocker, CATALYST_UPDATE_SERVICE_SOCKET: sock },
			{ useCache: false },
		);
		expect(cap).toMatchObject({ updateMode: "host-both", canTriggerUpdate: true, managedByHost: true });
		expect(cap.hostUpdate?.lastRun?.targetVersion).toBe("1.97.2");
	});

	it("reports host-socket without host-managed automation", async () => {
		const sock = await fakeHost("socket");
		const cap = await resolveUpdateCapability(
			{ ...noDocker, CATALYST_UPDATE_SERVICE_SOCKET: sock },
			{ useCache: false },
		);
		expect(cap).toMatchObject({ updateMode: "host-socket", canTriggerUpdate: true, managedByHost: false });
	});

	it("reports host-timer as read-only with no trigger", async () => {
		const cap = await resolveUpdateCapability(
			{ ...noDocker, CATALYST_UPDATE_SERVICE_SOCKET: "", CATALYST_UPDATE_MODE: "host-timer" },
			{ useCache: false },
		);
		expect(cap).toMatchObject({ updateMode: "host-timer", canTriggerUpdate: false, managedByHost: true });
	});

	it("reports disabled with the install command", async () => {
		const cap = await resolveUpdateCapability(
			{ ...noDocker, CATALYST_UPDATE_SERVICE_SOCKET: "" },
			{ useCache: false },
		);
		expect(cap.updateMode).toBe("disabled");
		expect(cap.canTriggerUpdate).toBe(false);
		expect(cap.updateUnavailableReason).toMatch(/--auto-update=both/);
	});
});

describe("host state handling", () => {
	it("drops non-string and oddly named fields", () => {
		expect(
			sanitizeHostState({ mode: "both", lastRun: { status: "ok", "bad key": "x", n: 1 } }),
		).toEqual({ mode: "both", lastCheck: undefined, lastRun: { status: "ok" } });
		expect(sanitizeHostState("nope")).toBeNull();
	});

	it("returns null when the socket is missing", async () => {
		expect(await requestHostUpdateStatus("/nonexistent/x.sock", 200)).toBeNull();
	});

	it("shares one host probe across concurrent callers", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cap-"));
		dirs.push(dir);
		const socketPath = path.join(dir, "update.sock");
		let probes = 0;
		const server = net.createServer((socket) => {
			socket.once("data", (chunk) => {
				probes += 1;
				if (chunk.toString().trim() === '{"action":"status"}') {
					socket.end(`${JSON.stringify({ status: "state", mode: "both" })}\n`);
				} else socket.end();
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));

		const env = { ...noDocker, CATALYST_UPDATE_SERVICE_SOCKET: socketPath };
		const [a, b] = await Promise.all([
			resolveUpdateCapability(env),
			resolveUpdateCapability(env),
		]);

		expect(a.updateMode).toBe("host-both");
		expect(b.updateMode).toBe("host-both");
		expect(probes).toBe(1);
	});
});
