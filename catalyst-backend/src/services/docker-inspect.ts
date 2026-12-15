import { execFile } from "child_process";
import fs from "fs";

/**
 * Async, cached Docker self-inspection.
 *
 * The previous spawnSync calls blocked the event loop for up to 8 s per probe
 * (and up to two probes per update check). Container labels and image ref do
 * not change while the container runs, so both are probed once asynchronously
 * with execFile and memoised for the process lifetime.
 */

function dockerBin(): string {
	return process.env.DOCKER_BIN || "docker";
}

function readContainerId(): string | null {
	try {
		const cgroup = fs.readFileSync("/proc/self/cgroup", "utf-8");
		const match = cgroup.match(/([0-9a-f]{64})/);
		if (match?.[1]) return match[1];
	} catch {
		// cgroup may be missing outside Linux
	}
	try {
		const hostname = fs.readFileSync("/etc/hostname", "utf-8").trim();
		if (hostname) return hostname;
	} catch {
		return null;
	}
	return null;
}

function runDockerInspect(args: string[]): Promise<string | null> {
	return new Promise((resolve) => {
		try {
			execFile(
				dockerBin(),
				["inspect", ...args],
				{ encoding: "utf-8", timeout: 8000, maxBuffer: 1024 * 1024 },
				(error, stdout) => {
					if (error || !stdout) {
						resolve(null);
						return;
					}
					resolve(stdout.trim() || null);
				},
			);
		} catch {
			resolve(null);
		}
	});
}

let selfLabelsPromise: Promise<Record<string, string> | null> | null = null;
let selfImageRefPromise: Promise<string | null> | null = null;
let cachedLabels: Record<string, string> | null = null;
let labelsResolved = false;

export function inspectDockerSelfLabels(): Promise<Record<string, string> | null> {
	if (!selfLabelsPromise) {
		const id = readContainerId();
		selfLabelsPromise = id
			? runDockerInspect(["--format", "{{json .Config.Labels}}", id]).then((out) => {
					let labels: Record<string, string> | null = null;
					if (out) {
						try {
							labels = JSON.parse(out) as Record<string, string>;
						} catch {
							labels = null;
						}
					}
					cachedLabels = labels;
					labelsResolved = true;
					return labels;
				})
			: Promise.resolve(null).then(() => {
					labelsResolved = true;
					return null;
				});
	}
	return selfLabelsPromise;
}

/** Already-resolved labels for synchronous callers; never spawns. */
export function getCachedDockerSelfLabels(): Record<string, string> | null {
	return labelsResolved ? cachedLabels : null;
}

export function inspectDockerSelfImageRef(): Promise<string | null> {
	if (!selfImageRefPromise) {
		const id = readContainerId();
		selfImageRefPromise = id
			? runDockerInspect(["--format", "{{.Config.Image}}", id])
			: Promise.resolve(null);
	}
	return selfImageRefPromise;
}

/** Test helper: clear memoised probes. */
export function __resetDockerInspectCache(): void {
	selfLabelsPromise = null;
	selfImageRefPromise = null;
	cachedLabels = null;
	labelsResolved = false;
}
