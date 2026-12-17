/**
 * Client for the host-side Catalyst update service (#437).
 *
 * Giving the backend `/var/run/docker.sock` just to move the panel to a newer
 * release hands the web-facing process host-root-equivalent control. The
 * alternative in `catalyst-docker/host-update/` is a systemd socket-activated
 * service that owns the update: the panel can ask for one operation, "update
 * this installation", and read its progress — the command, files and arguments
 * stay operator-owned.
 *
 * Protocol (newline-delimited JSON over a UNIX stream socket, one line per
 * frame). The backend sends one request and the service streams status frames:
 *
 *   -> {"action":"update"}   (the host resolves the release; review S6)
 *   <- {"status":"accepted"}
 *   <- {"status":"progress","message":"..."}
 *   <- {"status":"pulling"} | {"status":"restarting"}
 *   <- {"status":"completed","release":"v1.94.0"}
 *   <- {"status":"failed","message":"..."}
 *
 * The connection drops when `compose up -d` recreates the backend; that is
 * expected for a successful update and is reported as `restarting`.
 */
import fs from "fs";
import net from "net";
import type { UpdateLevel } from "../lib/update-levels.js";

export const DEFAULT_UPDATE_SOCKET = "/run/catalyst-update/update.sock";

export type HostUpdatePhase =
	| "accepted"
	| "pulling"
	| "restarting"
	| "completed"
	| "failed"
	| "progress"
	| "up-to-date"
	| "busy"
	| "deferred";

export interface HostUpdateFrame {
	phase: HostUpdatePhase;
	message: string | null;
	release: string | null;
}

export type HostUpdateResult =
	| { ok: true; state: "restarting" | "completed" | "up-to-date"; message: string }
	| { ok: false; state: "failed"; message: string }
	| { ok: false; state: "unavailable"; message: string };

/** Drive socket of the host update service; empty when not configured. */
export function hostUpdateSocketPath(
	env: Record<string, string | undefined> = process.env,
): string {
	const configured = env.CATALYST_UPDATE_SERVICE_SOCKET;
	if (configured === undefined) return DEFAULT_UPDATE_SOCKET;
	return configured.trim();
}

/** True when the host update service socket is mounted into the backend. */
export function hostUpdateServiceAvailable(socketPath = hostUpdateSocketPath()): boolean {
	if (!socketPath) return false;
	try {
		return fs.statSync(socketPath).isSocket();
	} catch {
		return false;
	}
}

const PHASES: ReadonlySet<string> = new Set<HostUpdatePhase>([
	"accepted",
	"pulling",
	"restarting",
	"completed",
	"failed",
	"progress",
	"up-to-date",
	"busy",
	"deferred",
]);

/** Parse one protocol line; null for anything that is not a known frame. */
export function parseHostUpdateFrame(line: string): HostUpdateFrame | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	const status = record.status;
	if (typeof status !== "string" || !PHASES.has(status)) return null;
	return {
		phase: status as HostUpdatePhase,
		message:
			typeof record.message === "string" && record.message
				? record.message.slice(0, 2000)
				: null,
		release: typeof record.release === "string" ? record.release : null,
	};
}

export interface HostUpdateRequest {
	socketPath?: string;
	timeoutMs?: number;
	/** How far the update may go; omitted keeps the host's default policy. */
	level?: UpdateLevel;
	onFrame?: (frame: HostUpdateFrame) => void;
}

/**
 * Ask the host service to update this installation.
 *
 * A dropped connection after `restarting` (the service recreating this very
 * container) counts as success: the next process decides whether the requested
 * release actually runs (#393). Any other close without a terminal frame is a
 * failure.
 */
export async function requestHostUpdate(options: HostUpdateRequest): Promise<HostUpdateResult> {
	const socketPath = options.socketPath ?? hostUpdateSocketPath();
	const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
	if (!hostUpdateServiceAvailable(socketPath)) {
		return {
			ok: false,
			state: "unavailable",
			message:
				`The host update service is not available (${socketPath} is not a socket). ` +
				"Install it from catalyst-docker/host-update/ to update from the panel without " +
				"mounting the Docker socket into the backend.",
		};
	}

	return new Promise<HostUpdateResult>((resolve) => {
		let settled = false;
		let lastPhase: HostUpdatePhase | null = null;
		let terminalMessage: string | null = null;
		let sawRestarting = false;
		let buffer = "";

		const finish = (result: HostUpdateResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};

		const socket = net.connect({ path: socketPath });
		const timer = setTimeout(() => {
			finish({
				ok: false,
				state: "failed",
				message: `The host update service did not finish within ${Math.round(timeoutMs / 1000)}s`,
			});
		}, timeoutMs);
		timer.unref?.();

		const handleLine = (line: string) => {
			const frame = parseHostUpdateFrame(line);
			if (!frame) return;
			lastPhase = frame.phase;
			terminalMessage = frame.message ?? terminalMessage;
			options.onFrame?.(frame);

			if (frame.phase === "restarting") sawRestarting = true;
			if (frame.phase === "completed") {
				finish({
					ok: true,
					state: "completed",
					message: frame.message ?? "Update completed",
				});
			}
			if (frame.phase === "up-to-date") {
				finish({
					ok: true,
					state: "up-to-date",
					message: frame.message ?? "Already running the latest release",
				});
			}
			if (frame.phase === "busy" || frame.phase === "deferred") {
				finish({
					ok: false,
					state: "failed",
					message:
						frame.message ??
						"The host update service could not start the update",
				});
			}
			if (frame.phase === "failed") {
				finish({
					ok: false,
					state: "failed",
					message: frame.message ?? "The host update service reported a failure",
				});
			}
		};

		socket.setEncoding("utf8");
		socket.on("connect", () => {
			socket.write(
				`${JSON.stringify(
					options.level
						? { action: "update", level: options.level }
						: { action: "update" },
				)}\n`,
			);
		});
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let index = buffer.indexOf("\n");
			while (index !== -1) {
				handleLine(buffer.slice(0, index));
				buffer = buffer.slice(index + 1);
				index = buffer.indexOf("\n");
			}
		});
		socket.on("error", (error: Error) => {
			finish({
				ok: false,
				state: "failed",
				message: `Could not reach the host update service: ${error.message}`,
			});
		});
		socket.on("close", () => {
			if (buffer.trim()) handleLine(buffer);
			if (settled) return;
			if (sawRestarting || lastPhase === "restarting" || lastPhase === "accepted" || lastPhase === "pulling") {
				// The service recreated this container: verification happens at boot.
				finish({
					ok: true,
					state: "restarting",
					message:
						terminalMessage ??
						"Update started: the host service is recreating the panel containers.",
				});
				return;
			}
			finish({
				ok: false,
				state: "failed",
				message:
					terminalMessage ?? "The host update service closed the connection unexpectedly",
			});
		});
	});
}
