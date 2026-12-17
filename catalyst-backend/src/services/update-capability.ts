/**
 * What the panel can honestly offer for panel updates (plan §5.1).
 *
 * `isDocker` says nothing about whether an update can run; this resolver does.
 * The host update service is the only supported path. The legacy Docker-socket
 * overlay is reported as deprecated.
 */
import fs from "fs";
import net from "net";
import { hostUpdateServiceAvailable, hostUpdateSocketPath } from "./host-update-client.js";

export type UpdateMode = "host-both" | "host-socket" | "host-timer" | "docker-socket" | "disabled";

export interface HostUpdateState {
	mode?: string;
	lastCheck?: Record<string, string>;
	lastRun?: Record<string, string>;
}

export interface UpdateCapability {
	updateMode: UpdateMode;
	canTriggerUpdate: boolean;
	/** True when the host timer owns automatic updates (panel switches are read-only). */
	managedByHost: boolean;
	updateUnavailableReason: string | null;
	hostUpdate: HostUpdateState | null;
}

const MAX_STATE_BYTES = 8 * 1024;
// The host service is socket-activated (Accept=yes): every status probe spawns
// one process instance. Polling it on every admin request used to trip
// systemd's trigger limit (10 starts/min) and kill the socket, so the resolved
// capability is cached longer and concurrent callers share one probe.
const CACHE_MS = 30_000;
let cache: { at: number; value: UpdateCapability } | null = null;
let inFlight: Promise<UpdateCapability> | null = null;

export function invalidateUpdateCapability(): void {
	cache = null;
	inFlight = null;
}

/** Strip a host state frame down to string scalars (defence against odd input). */
export function sanitizeHostState(raw: unknown): HostUpdateState | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	const pick = (value: unknown): Record<string, string> | undefined => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (typeof v === "string" && /^[A-Za-z]{1,32}$/.test(k)) out[k] = v.slice(0, 500);
		}
		return out;
	};
	return {
		mode: typeof record.mode === "string" ? record.mode.slice(0, 32) : undefined,
		lastCheck: pick(record.lastCheck),
		lastRun: pick(record.lastRun),
	};
}

/** Ask the host service for its public state; null on any problem. */
export function requestHostUpdateStatus(
	socketPath = hostUpdateSocketPath(),
	timeoutMs = 1_000,
): Promise<HostUpdateState | null> {
	return new Promise((resolve) => {
		let buffer = "";
		let done = false;
		const finish = (value: HostUpdateState | null) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(value);
		};
		const socket = net.connect({ path: socketPath });
		const timer = setTimeout(() => finish(null), timeoutMs);
		timer.unref?.();
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write('{"action":"status"}\n'));
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			if (buffer.length > MAX_STATE_BYTES) return finish(null);
			const nl = buffer.indexOf("\n");
			if (nl === -1) return;
			try {
				const frame = JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>;
				finish(frame.status === "state" ? sanitizeHostState(frame) : null);
			} catch {
				finish(null);
			}
		});
		socket.on("error", () => finish(null));
		socket.on("close", () => finish(null));
	});
}

function legacyDockerSocketMounted(env: Record<string, string | undefined>): boolean {
	const path = env.DOCKER_SOCKET_PATH || "/var/run/docker.sock";
	try {
		return fs.statSync(path).isSocket();
	} catch {
		return false;
	}
}

const HOW_TO =
	"Enable host-managed updates on the server: sudo bash install.sh --update --auto-update=both";

export async function resolveUpdateCapability(
	env: Record<string, string | undefined> = process.env,
	options: { useCache?: boolean } = {},
): Promise<UpdateCapability> {
	const useCache = options.useCache !== false;
	if (useCache && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
	if (useCache && inFlight) return inFlight;

	const probe = async (): Promise<UpdateCapability> => {
		const declared = (env.CATALYST_UPDATE_MODE ?? "off").trim();
		let value: UpdateCapability;

		if (hostUpdateServiceAvailable(hostUpdateSocketPath(env))) {
			const state = await requestHostUpdateStatus(hostUpdateSocketPath(env));
			const hostMode = state?.mode ?? declared.replace(/^host-/, "");
			const updateMode: UpdateMode = hostMode === "socket" ? "host-socket" : "host-both";
			value = {
				updateMode,
				canTriggerUpdate: true,
				managedByHost: updateMode === "host-both",
				updateUnavailableReason: null,
				hostUpdate: state,
			};
		} else if (declared === "host-timer") {
			value = {
				updateMode: "host-timer",
				canTriggerUpdate: false,
				managedByHost: true,
				updateUnavailableReason:
					"Automatic updates are managed by the host timer. Manual updates run on the server (bash update.sh).",
				hostUpdate: null,
			};
		} else if (legacyDockerSocketMounted(env)) {
			value = {
				updateMode: "docker-socket",
				canTriggerUpdate: true,
				managedByHost: false,
				updateUnavailableReason: null,
				hostUpdate: null,
			};
		} else {
			value = {
				updateMode: "disabled",
				canTriggerUpdate: false,
				managedByHost: false,
				updateUnavailableReason: `Panel updates are not configured. ${HOW_TO}`,
				hostUpdate: null,
			};
		}
		return value;
	};

	if (!useCache) return probe();
	inFlight = probe()
		.then((value) => {
			cache = { at: Date.now(), value };
			return value;
		})
		.finally(() => {
			inFlight = null;
		});
	return inFlight;
}
