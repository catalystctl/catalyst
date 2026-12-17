import { resolveUpdateCapability } from "./update-capability.js";
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { spawn } from "child_process";
import { captureSystemError } from "./error-logger.js";
import {
	getCachedDockerSelfLabels,
	inspectDockerSelfImageRef,
	inspectDockerSelfLabels,
} from "./docker-inspect.js";
import { getCurrentVersion } from "../lib/panel-version.js";
import { getAutoUpdateSettings, DEFAULT_AUTO_UPDATE_INTERVAL_MS } from "./auto-update-settings.js";
import {
	buildPinPersistScript,
	detectPinnedInstallation,
	imagePinEnv,
	isDigestImageRef,
	resolveReleaseImagePins,
} from "./release-images.js";
import {
	hostUpdateServiceAvailable,
	hostUpdateSocketPath,
	requestHostUpdate,
} from "./host-update-client.js";
import {
	computeReleaseTargets,
	emptyUpdateTargets,
	type UpdateLevel,
	type UpdateTargets,
} from "../lib/update-levels.js";
import { getWsGateway } from "../websocket/gateway.js";

export { getCurrentVersion };

export interface UpdateStatus {
	currentVersion: string;
	latestVersion: string | null;
	updateAvailable: boolean;
	/** Best available target per update level (patch/minor/major), or null. */
	availableUpdates: UpdateTargets;
	releaseUrl: string | null;
	publishedAt: string | null;
	lastCheckedAt: string | null;
	isDocker: boolean;
	autoUpdateEnabled: boolean;
	/** Apply a new panel release without an admin confirming it. */
	autoUpdateAutoTrigger: boolean;
	/** Panel release-check cadence, in milliseconds. */
	autoUpdateIntervalMs: number;
	/** Whether update polling is currently scheduled in this process. */
	autoUpdatePolling: boolean;
}

/**
 * Coarse progress state for a panel self-update, polled by the frontend
 * while an update runs. `idle` between updates; `pulling` while compose
 * downloads images; `restarting` once `compose up -d` has been launched
 * (the panel goes down briefly); `failed` when the pull/check phase
 * errored (the restarting phase cannot report failure — the process may
 * be killed at any moment during it).
 */
export interface UpdateState {
	state: "idle" | "pulling" | "restarting" | "failed";
	message: string | null;
	startedAt: string | null;
	updatedAt: string | null;
	logs: string[];
}

const MAX_UPDATE_LOG_LINES = 500;

let updateLogs: string[] = [];

function appendUpdateLog(line: string) {
	const ansiPattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
	const cleaned = line.replace(ansiPattern, "").trim();
	if (!cleaned) return;
	updateLogs.push(cleaned);
	if (updateLogs.length > MAX_UPDATE_LOG_LINES) {
		updateLogs = updateLogs.slice(updateLogs.length - MAX_UPDATE_LOG_LINES);
	}
	updateState = {
		...updateState,
		logs: [...updateLogs],
		updatedAt: new Date().toISOString(),
	};
}

function appendUpdateChunk(chunk: unknown) {
	const text = String(chunk ?? "");
	const parts = text.split(/\r?\n|\r/);
	for (const part of parts) {
		if (part.trim()) appendUpdateLog(part);
	}
}

function clearUpdateLogs() {
	updateLogs = [];
}

let updateState: UpdateState = {
	state: "idle",
	message: null,
	startedAt: null,
	updatedAt: null,
	logs: [],
};

/**
 * P1-31: event vocabulary for the admin `panel_update_state` stream.
 *
 * These are the frontend modal's PHASE names (UpdateProgressModal maps
 * `phase` against `idle/pulling/restarting/failed`) — not free-form labels.
 * `completed` is only emitted once the panel is verifiably back up; the
 * historical mapping (`restarting→installing`) plus a premature `completed`
 * right after spawning `compose up -d` left the modal in unknown states and
 * the "update available" flyout stale until a manual page refresh.
 */
type PanelUpdateEventState =
	| "idle"
	| "pulling"
	| "restarting"
	| "failed"
	| "completed";

/** Maps the internal UpdateState onto panel_update_state event states. */
const UPDATE_STATE_EVENT: Record<UpdateState["state"], PanelUpdateEventState | null> = {
	idle: "idle",
	pulling: "pulling",
	restarting: "restarting",
	failed: "failed",
};

/** Best-effort admin push; emission failures must never break the update flow. */
function emitPanelUpdateState(state: PanelUpdateEventState, message?: string | null) {
	try {
		getWsGateway()?.pushToAdminSubscribers("panel_update_state", {
			type: "panel_update_state",
			state,
			...(typeof message === "string" ? { message } : {}),
			timestamp: new Date().toISOString(),
		});
	} catch {
		/* best-effort */
	}
}

function emitPanelUpdateAvailable(currentVersion: string, latestVersion: string | null) {
	try {
		getWsGateway()?.pushToAdminSubscribers("panel_update_available", {
			type: "panel_update_available",
			currentVersion,
			latestVersion,
			timestamp: new Date().toISOString(),
		});
	} catch {
		/* best-effort */
	}
}

/**
 * Durable record of a panel self-update attempt.
 *
 * `docker compose up -d` recreates this very container, so the dying process
 * cannot report the outcome: a NEW process boots and has to decide whether the
 * requested release is actually running (#393). `update-attempt.json` is
 * written by the process that starts the update (id, from/to version, phase);
 * `update-result.json` is the verdict the next process writes at boot —
 * `completed` only when the running version matches the requested release,
 * `unconfirmed` otherwise.
 *
 * Both files live in the panel state directory. The default Compose stack
 * mounts it as the dedicated `catalyst-panel-data` volume, so it survives
 * container recreation; a marker directly under `/var/lib/catalyst` did not
 * (only the servers/backups/plugins subdirectories are volumes), which is why
 * the old boot hook could never report completion.
 *
 * It is NOT the shared temp directory: `/tmp/<predictable-name>` is a symlink
 * target for any local user (CWE-377). The panel's own state root is writable
 * by the backend user only.
 */
export interface UpdateAttempt {
	attemptId: string;
	/** Version that was running when the update was requested. */
	fromVersion: string;
	/** Release the update was requested for (null when it could not be resolved). */
	targetVersion: string | null;
	startedAt: string;
	phase: "pulling" | "restarting";
}

export interface UpdateResult {
	status: "completed" | "unconfirmed";
	attemptId: string | null;
	targetVersion: string | null;
	/** Version the new process is actually running. */
	runningVersion: string;
	at: string;
	reason?: "version-mismatch" | "target-unknown" | "no-attempt";
}

/** `UpdateState` plus the durable attempt/result the UI verifies against. */
export interface UpdateStateSnapshot extends UpdateState {
	attempt: UpdateAttempt | null;
	result: UpdateResult | null;
}

export function updateStateDir(): string {
	return process.env.CATALYST_STATE_DIR || "/var/lib/catalyst/panel";
}

function updateAttemptPath(): string {
	return path.join(updateStateDir(), "update-attempt.json");
}

function updateResultPath(): string {
	return path.join(updateStateDir(), "update-result.json");
}

function ensureUpdateStateDir(): string | null {
	try {
		fs.mkdirSync(updateStateDir(), { recursive: true, mode: 0o700 });
		return updateStateDir();
	} catch {
		return null;
	}
}

/** Write JSON through an exclusive temp file + rename (never follows a symlink target). */
function writeJsonAtomic(target: string, value: unknown): boolean {
	const dir = ensureUpdateStateDir();
	if (!dir) return false;
	const tmp = path.join(
		dir,
		`.${path.basename(target)}.${process.pid}.${Date.now()}.${Math.random()
			.toString(36)
			.slice(2, 8)}.tmp`,
	);
	try {
		fs.writeFileSync(tmp, JSON.stringify(value, null, 2), {
			flag: "wx",
			mode: 0o600,
		});
		fs.renameSync(tmp, target);
		return true;
	} catch {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* best-effort */
		}
		return false;
	}
}

function readJson<T>(file: string): T | null {
	try {
		return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
	} catch {
		return null;
	}
}

export function readUpdateAttempt(): UpdateAttempt | null {
	return readJson<UpdateAttempt>(updateAttemptPath());
}

export function readUpdateResult(): UpdateResult | null {
	return readJson<UpdateResult>(updateResultPath());
}

function normalizeReleaseVersion(
	version: string | null | undefined,
): string | null {
	if (!version) return null;
	const normalized = version.trim().replace(/^v/i, "");
	return /^\d+\.\d+(\.\d+)?$/.test(normalized) ? normalized : null;
}

/** True when `running` is the requested release or newer. */
function releaseAtLeast(running: string, target: string): boolean {
	const runningParts = running.split(".").map(Number);
	const targetParts = target.split(".").map(Number);
	const length = Math.max(runningParts.length, targetParts.length);
	for (let i = 0; i < length; i++) {
		const r = runningParts[i] ?? 0;
		const t = targetParts[i] ?? 0;
		if (r > t) return true;
		if (r < t) return false;
	}
	return true;
}

/**
 * Does the version this process is running prove the attempt landed?
 *
 * A known target must be met (or exceeded). Without one, only a version
 * CHANGE proves the container actually swapped — an old instance that is still
 * healthy reports its old version and must stay unconfirmed (#393).
 */
export function updateConfirmsRelease(
	attempt: Pick<UpdateAttempt, "targetVersion" | "fromVersion">,
	runningVersion: string,
): boolean {
	const running = normalizeReleaseVersion(runningVersion);
	if (!running) return false;
	const target = normalizeReleaseVersion(attempt.targetVersion);
	if (target) return releaseAtLeast(running, target);
	const from = normalizeReleaseVersion(attempt.fromVersion);
	return Boolean(from) && running !== from;
}

/**
 * Start a fresh attempt. Clears the previous result so a completed update from
 * an earlier run can never confirm this one.
 */
function beginUpdateAttempt(
	targetVersion: string | null,
): UpdateAttempt | null {
	const attempt: UpdateAttempt = {
		attemptId: randomUUID(),
		fromVersion: getCurrentVersion(),
		targetVersion: normalizeReleaseVersion(targetVersion),
		startedAt: new Date().toISOString(),
		phase: "pulling",
	};
	try {
		fs.rmSync(updateResultPath(), { force: true });
	} catch {
		/* best-effort */
	}
	return writeJsonAtomic(updateAttemptPath(), attempt) ? attempt : null;
}

function clearUpdateAttempt(): void {
	try {
		fs.rmSync(updateAttemptPath(), { force: true });
	} catch {
		/* best-effort */
	}
}

/**
 * Record that the `restarting` phase has begun — the compose helper is about
 * to recreate this container. The NEW process reads the attempt at boot.
 */
function markUpdateInFlight(): void {
	const existing = readUpdateAttempt();
	if (!existing) {
		writeJsonAtomic(updateAttemptPath(), {
			attemptId: randomUUID(),
			fromVersion: getCurrentVersion(),
			targetVersion: null,
			startedAt: new Date().toISOString(),
			phase: "restarting",
		} satisfies UpdateAttempt);
		return;
	}
	writeJsonAtomic(updateAttemptPath(), {
		...existing,
		phase: "restarting",
	} satisfies UpdateAttempt);
}

/**
 * Called once the new process is up (after listen). Reconciles a previous
 * process's attempt: writes the durable result, clears the attempt, and only
 * announces `completed` when the running version is the requested release.
 * Best-effort throughout — never blocks or breaks boot.
 */
export function emitUpdateCompletedFromBoot(): void {
	try {
		const attempt = readUpdateAttempt();
		if (!attempt) return;

		const runningVersion = getCurrentVersion();
		const confirmed = updateConfirmsRelease(attempt, runningVersion);
		const result: UpdateResult = {
			status: confirmed ? "completed" : "unconfirmed",
			attemptId: attempt.attemptId,
			targetVersion: attempt.targetVersion,
			runningVersion,
			at: new Date().toISOString(),
			...(confirmed
				? {}
				: {
						reason: attempt.targetVersion
							? ("version-mismatch" as const)
							: ("target-unknown" as const),
					}),
		};
		writeJsonAtomic(updateResultPath(), result);
		clearUpdateAttempt();

		if (confirmed) {
			emitPanelUpdateState(
				"completed",
				`Panel update complete — now running v${runningVersion}.`,
			);
			return;
		}
		// A healthy OLD instance is exactly the failure #393 reports: the
		// container came back but the requested release is not running. Say so
		// instead of announcing a completion that did not happen.
		emitPanelUpdateState(
			"failed",
			attempt.targetVersion
				? `Panel restarted but is still running v${runningVersion}; v${attempt.targetVersion} was requested.`
				: `Panel restarted but the installed release could not be confirmed (running v${runningVersion}).`,
		);
	} catch {
		/* best-effort */
	}
}

function setUpdateState(state: UpdateState["state"], message?: string | null) {
	if (state === "pulling") {
		clearUpdateLogs();
	}
	updateState = {
		state,
		message: message ?? null,
		startedAt:
			state === "pulling"
				? new Date().toISOString()
				: updateState.startedAt,
		updatedAt: new Date().toISOString(),
		logs: [...updateLogs],
	};
	// P1-31: mirror every lifecycle transition to admin SSE subscribers.
	// `restarting` also records the attempt the NEXT process reads at boot to
	// verify the release and announce `completed` (this process is about to be
	// killed).
	if (state === "restarting") markUpdateInFlight();
	const event = UPDATE_STATE_EVENT[state];
	if (event) emitPanelUpdateState(event, message ?? null);
}

export function getUpdateState(): UpdateStateSnapshot {
	return {
		...updateState,
		logs: [...updateLogs],
		attempt: readUpdateAttempt(),
		result: readUpdateResult(),
	};
}

let cachedStatus: UpdateStatus = {
	currentVersion: getCurrentVersion(),
	latestVersion: null,
	updateAvailable: false,
	availableUpdates: emptyUpdateTargets(),
	releaseUrl: null,
	publishedAt: null,
	lastCheckedAt: null,
	isDocker: false,
	autoUpdateEnabled: false,
	autoUpdateAutoTrigger: false,
	autoUpdateIntervalMs: DEFAULT_AUTO_UPDATE_INTERVAL_MS,
	autoUpdatePolling: false,
};

let checkInterval: ReturnType<typeof setInterval> | null = null;

function normalizeVersion(version: string): string {
	return version.replace(/^v/, "");
}

function compareVersions(current: string, latest: string): boolean {
	const currentParts = normalizeVersion(current).split(".").map(Number);
	const latestParts = normalizeVersion(latest).split(".").map(Number);
	const maxLen = Math.max(currentParts.length, latestParts.length);
	for (let i = 0; i < maxLen; i++) {
		const cur = currentParts[i] || 0;
		const lat = latestParts[i] || 0;
		if (lat > cur) return true;
		if (lat < cur) return false;
	}
	return false;
}

export async function checkForUpdate(logger?: any): Promise<UpdateStatus> {
	const currentVersion = getCurrentVersion();
	const isDockerEnv = isDocker();
	const settings = await getAutoUpdateSettings();

	try {
		// The release LIST (not /latest) so the panel can offer patch/minor/major
		// target choices; the newest stable entry is still the "latest" release.
		const response = await fetch(
			"https://api.github.com/repos/catalystctl/catalyst/releases?per_page=100",
			{ signal: AbortSignal.timeout(10_000) },
		);
		if (!response.ok) {
			throw new Error(`GitHub API returned ${response.status}`);
		}
		const data = await response.json();
		if (!Array.isArray(data)) {
			throw new Error("GitHub API returned an unexpected release list");
		}

		const { latestVersion, targets: availableUpdates } = computeReleaseTargets(
			currentVersion,
			data,
		);
		const latestRelease = latestVersion
			? (data as Array<Record<string, unknown>>).find(
					(release) => release && release.tag_name === latestVersion,
				)
			: undefined;
		const releaseUrl = latestRelease?.html_url
			? String(latestRelease.html_url)
			: null;
		const publishedAt = latestRelease?.published_at
			? String(latestRelease.published_at)
			: null;

		const updateAvailable =
			latestVersion !== null &&
			currentVersion !== "unknown" &&
			compareVersions(currentVersion, latestVersion);

		// P1-31: announce only fresh discoveries so repeated polls (or the
		// manual /check re-run) do not re-broadcast the same release.
		const alreadyAnnounced =
			cachedStatus.updateAvailable && cachedStatus.latestVersion === latestVersion;

		cachedStatus = {
			currentVersion,
			latestVersion,
			updateAvailable,
			availableUpdates,
			releaseUrl,
			publishedAt,
			lastCheckedAt: new Date().toISOString(),
			isDocker: isDockerEnv,
			autoUpdateEnabled: settings.enabled,
			autoUpdateAutoTrigger: settings.autoTrigger,
			autoUpdateIntervalMs: settings.intervalMs,
			autoUpdatePolling: checkInterval !== null,
		};

		if (updateAvailable && !alreadyAnnounced) {
			emitPanelUpdateAvailable(currentVersion, latestVersion);
		}

		if (logger) {
			logger.info(
				{ currentVersion, latestVersion, updateAvailable },
				"Update check completed",
			);
		}

		return cachedStatus;
	} catch (error: any) {
		if (logger) {
			logger.error({ err: error }, "Failed to check for updates");
		}
		captureSystemError({
			level: "error",
			component: "AutoUpdater",
			message: error?.message || "Failed to check for updates",
			stack: error?.stack,
			metadata: { context: "check_for_update" },
		}).catch(() => {});

		cachedStatus = {
			currentVersion,
			latestVersion: null,
			updateAvailable: false,
			availableUpdates: emptyUpdateTargets(),
			releaseUrl: null,
			publishedAt: null,
			lastCheckedAt: new Date().toISOString(),
			isDocker: isDockerEnv,
			autoUpdateEnabled: settings.enabled,
			autoUpdateAutoTrigger: settings.autoTrigger,
			autoUpdateIntervalMs: settings.intervalMs,
			autoUpdatePolling: checkInterval !== null,
		};

		return cachedStatus;
	}
}

export function isDocker(): boolean {
	try {
		if (fs.existsSync("/.dockerenv")) {
			return true;
		}
		const cgroup = fs.readFileSync("/proc/self/cgroup", "utf-8");
		return cgroup.includes("docker");
	} catch {
		return false;
	}
}

export function getComposePath(
	options: { labels?: Record<string, string> | null } = {},
): string {
	return resolveComposeContext(options)?.composePath ?? "/app/docker-compose.yml";
}

export interface ComposeContext {
	/** First (base) file — what operators mean by "the compose file". */
	composePath: string;
	/** Project working directory: relative paths inside the files resolve here. */
	composeDir: string;
	/** Every `-f` file in ACTIVE order (base first, overlays after). */
	composeFiles: string[];
	/** Active Compose project name, when the engine labels expose it. */
	projectName: string | null;
	/**
	 * Configured `AUTO_UPDATE_DOCKER_COMPOSE_PATH` entries the backend cannot
	 * see, resolved and deduplicated (#454).
	 *
	 * Empty when nothing is configured or every configured file exists. When it
	 * is not empty the update path must refuse to run: `composeFiles` only holds
	 * what was visible, so recreating the stack from it silently drops whatever
	 * the missing overlay contributed (a `security_opt`, a port binding, …).
	 */
	missingFiles: string[];
}

export function composePathFromLabels(
	labels: Record<string, string> | null | undefined,
): string | null {
	return composeFilesFromLabels(labels)[0] ?? null;
}

export function composeFilesFromLabels(
	labels: Record<string, string> | null | undefined,
): string[] {
	if (!labels) return [];
	const files = labels["com.docker.compose.project.config_files"];
	if (files) {
		return files
			.split(",")
			.map((file) => file.trim())
			.filter(Boolean);
	}
	const dir = labels["com.docker.compose.project.working_dir"];
	return dir ? [path.join(dir, "docker-compose.yml")] : [];
}

/**
 * Parse a compose file override into an ORDERED list.
 *
 * `AUTO_UPDATE_DOCKER_COMPOSE_PATH` historically held a single base file (the
 * installer still writes that). An operator who deploys overlays by hand can
 * list them comma-separated, base first: `docker compose` is order-sensitive,
 * so the list is used verbatim as the argument list.
 */
export function composeFileListFromOverride(
	raw: string | null | undefined,
): string[] {
	if (!raw) return [];
	return raw
		.split(/[,\n]/)
		.map((file) => file.trim())
		.filter(Boolean);
}

/** Resolve to absolute paths, drop duplicates and files that do not exist. */
function uniqueExisting(files: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const file of files) {
		const resolved = path.resolve(file);
		if (seen.has(resolved) || !fs.existsSync(resolved)) continue;
		seen.add(resolved);
		out.push(resolved);
	}
	return out;
}

/** The mirror of `uniqueExisting`: resolved, deduplicated files that are absent. */
function uniqueMissing(files: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const file of files) {
		const resolved = path.resolve(file);
		if (seen.has(resolved) || fs.existsSync(resolved)) continue;
		seen.add(resolved);
		out.push(resolved);
	}
	return out;
}

export function formatDockerUpdateError(error: unknown): string {
	const code =
		error && typeof error === "object" && "code" in error
			? error.code
			: undefined;
	if (code === "ENOENT") {
		return (
			"docker CLI is not available in the backend container (spawn docker ENOENT). " +
			"Use a backend image that includes docker-cli and mount /var/run/docker.sock."
		);
	}
	return error instanceof Error ? error.message : "Docker update failed";
}

/**
 * Default socket the container engine listens on inside the backend container.
 * Kept as a constant so tests can point it at a temp path instead of a real daemon.
 */
export function containerSocketPath(): string {
	return process.env.DOCKER_SOCKET_PATH || "/var/run/docker.sock";
}

/**
 * Whether the backend can actually drive its own container engine.
 *
 * The socket is NOT mounted by default any more (security-audit S1-7): holding
 * it hands the web-facing backend host-root-equivalent access, so the default
 * deployment does not get it. When the socket is absent we say so explicitly
 * instead of letting `docker` fail with a confusing connection error — the fix
 * is an operator action (mount the socket), not a bug in the update itself.
 */
export function composeUpdateUnavailableReason(
	socketPath: string = containerSocketPath(),
): string | null {
	if (fs.existsSync(socketPath)) return null;
	const hostService = hostUpdateSocketPath();
	if (hostService) {
		return (
			`Neither the container engine socket (${socketPath}) nor the host update service ` +
			`(${hostService}) is available in the backend container. Panel self-update is disabled ` +
			"in this deployment, which is the default: it keeps the backend out of host-level " +
			"control. Install the host update service (catalyst-docker/host-update/install.sh) to " +
			"enable in-panel updates without the Docker socket, or run the deploy scripts on the host."
		);
	}
	return (
		`The container engine socket is not mounted in the backend container (${socketPath}). ` +
		"Panel self-update is disabled in this deployment, which is the default: it keeps the " +
		"backend out of host-level control. Install the host update service " +
		"(catalyst-docker/host-update/install.sh) to enable in-panel updates without the Docker " +
		"socket, start the stack with the auto-update override, or run the deploy scripts on the host."
	);
}

function dockerBin(): string {
	return process.env.DOCKER_BIN || "docker";
}

export async function inspectComposePathFromDocker(): Promise<string | null> {
	return composePathFromLabels(await inspectDockerSelfLabels());
}

/**
 * Image reference this backend container was created from.
 *
 * The compose project's `.env` is root-only on a versioned install, so the
 * backend may not be able to read the digests there. Its own image reference is
 * the next-best evidence that the installation is pinned (#423).
 */
export function inspectSelfImageRef(): Promise<string | null> {
	return inspectDockerSelfImageRef();
}

function inspectSelfLabels(): Record<string, string> | null {
	// Synchronous lookups only see an already-resolved probe; async callers
	// await inspectDockerSelfLabels() first. Never blocks the event loop.
	return getCachedDockerSelfLabels();
}

/**
 * Resolve which compose project the self-update helper should drive.
 *
 * Precedence:
 *  1. An explicit MULTI-file override is an ordered `-f` list, used verbatim.
 *  2. The ACTIVE project's Compose labels — every file the running stack was
 *     started with, in `-f` order, plus its working directory and project
 *     name. The installer only records the base file, so the old code's
 *     `envPath` shortcut silently dropped the TLS/self-update overlays and
 *     `compose up -d` recreated services without them (#382).
 *  3. The single installer-recorded base file, then the image-baked defaults.
 *
 * Files the backend cannot see are never silently dropped from the report:
 * every branch carries them in `missingFiles` so the update path can abort
 * instead of recreating the stack without a configured overlay (#454).
 */
export function resolveComposeContext(
	options: {
		/** Compose labels of the running container; `null` skips the docker probe. */
		labels?: Record<string, string> | null;
	} = {},
): ComposeContext | null {
	const envFiles = composeFileListFromOverride(
		process.env.AUTO_UPDATE_DOCKER_COMPOSE_PATH,
	);
	const envExisting = uniqueExisting(envFiles);
	// #454: `uniqueExisting` drops whatever the backend cannot see, so a
	// configured overlay that is not mounted into this container would vanish
	// from the `-f` list and the recreated stack would silently lose it. Keep
	// the absent entries instead of losing them; `composeContextError` turns a
	// non-empty list into an abort before anything is pulled or recreated.
	const envMissing = uniqueMissing(envFiles);
	const labels =
		options.labels === undefined ? inspectSelfLabels() : options.labels;
	const labeledFiles = uniqueExisting(composeFilesFromLabels(labels));
	const labeledDir =
		labels?.["com.docker.compose.project.working_dir"] || null;
	const labeledProject = labels?.["com.docker.compose.project"] || null;

	// #382: treat an explicit multi-file override as the ordered list it is.
	if (envExisting.length > 1) {
		return {
			composePath: envExisting[0],
			composeDir: labeledDir || path.dirname(envExisting[0]),
			composeFiles: envExisting,
			projectName: labeledProject,
			missingFiles: envMissing,
		};
	}

	// The active project is the authority: it preserves the working directory,
	// the project name and the overlay order the operator actually deployed.
	if (labeledFiles.length > 0) {
		return {
			composePath: labeledFiles[0],
			composeDir: labeledDir || path.dirname(labeledFiles[0]),
			composeFiles: labeledFiles,
			projectName: labeledProject,
			missingFiles: envMissing,
		};
	}

	// Single explicit file (installer default), then image-baked defaults.
	const existing = uniqueExisting([
		...(envExisting.length === 1 ? envExisting : []),
		"/app/docker-compose.yml",
		path.resolve(process.cwd(), "..", "catalyst-docker", "docker-compose.yml"),
		path.resolve(process.cwd(), "docker-compose.yml"),
	]);
	if (existing[0]) {
		return {
			composePath: existing[0],
			composeDir: path.dirname(existing[0]),
			composeFiles: [existing[0]],
			projectName: null,
			missingFiles: envMissing,
		};
	}

	// Keep the historical behaviour for a configured path that does not exist
	// yet: report it so the failure names the operator's setting. The update
	// path never gets this far with an absent file — `composeContextError`
	// aborts first (#454); `getComposePath` and diagnostics still resolve it.
	if (envFiles[0]) {
		return {
			composePath: path.resolve(envFiles[0]),
			composeDir: path.dirname(path.resolve(envFiles[0])),
			composeFiles: [path.resolve(envFiles[0])],
			projectName: null,
			missingFiles: envMissing,
		};
	}
	return null;
}

/**
 * Async compose context: awaits the memoised, non-blocking docker label probe
 * before delegating to the pure resolver.
 */
export async function resolveComposeContextAsync(options: {
	labels?: Record<string, string> | null;
} = {}): Promise<ComposeContext | null> {
	if (options.labels !== undefined) {
		return resolveComposeContext({ labels: options.labels });
	}
	const labels = await inspectDockerSelfLabels();
	return resolveComposeContext({ labels });
}

/**
 * Why an update must not run against this context, or `null` when it may.
 *
 * Pure: it reads the context only, never the filesystem. A configured compose
 * file the backend cannot see is a hard error for the update path (#454) —
 * `composeFiles` is built from what was visible, so recreating the stack from
 * it drops the overlay's settings without a trace. The message names every
 * missing file so the operator knows what to mount or fix.
 */
export function composeContextError(
	context: ComposeContext | null | undefined,
): string | null {
	const missing = context?.missingFiles ?? [];
	if (missing.length === 0) return null;
	const single = missing.length === 1;
	return (
		`Update aborted: configured compose ${single ? "overlay" : "overlays"} ` +
		`${missing.join(", ")} ${single ? "is" : "are"} not visible to the backend. ` +
		`Fix AUTO_UPDATE_DOCKER_COMPOSE_PATH or mount the ${single ? "file" : "files"}, then retry.`
	);
}

/**
 * Build the `docker run … docker:cli compose …` argv for the helper.
 *
 * Every active file is passed as its own `-f`, in order; the project name is
 * pinned so the helper updates the SAME project instead of deriving a new one
 * from the directory name.
 *
 * `options.env` becomes `-e KEY=VALUE` on the helper container, which Compose
 * interpolates into the stack. Shell/`-e` values take precedence over the
 * project's `.env`, which is how a pinned installation is moved to another
 * release's image digests (#423). Values must be non-secret (image refs are).
 */
export function buildComposeHelperArgs(
	context: ComposeContext,
	args: string[],
	options: { detached?: boolean; env?: Record<string, string> } = {},
): string[] {
	const fileArgs = context.composeFiles.flatMap((file) => ["-f", file]);
	// Mount each directory that holds a compose file: overlays may live beside
	// the base file, and the helper must see the same host paths.
	const mounts = [
		context.composeDir,
		...context.composeFiles.map((file) => path.dirname(file)),
	];
	const mountArgs = [...new Set(mounts)].flatMap((dir) => ["-v", `${dir}:${dir}`]);
	const envArgs = Object.entries(options.env ?? {}).flatMap(([key, value]) => [
		"-e",
		`${key}=${value}`,
	]);
	return [
		"run",
		...(options.detached ? ["-d"] : []),
		"--rm",
		...(options.detached ? ["--name", "catalyst-apply-update"] : []),
		"-v",
		"/var/run/docker.sock:/var/run/docker.sock",
		...mountArgs,
		...envArgs,
		"-w",
		context.composeDir,
		"docker:cli",
		"compose",
		...fileArgs,
		...(context.projectName
			? ["--project-name", context.projectName]
			: []),
		"--project-directory",
		context.composeDir,
		...args,
	];
}

function spawnComposeHelper(
	context: ComposeContext,
	args: string[],
	options: { detached?: boolean; env?: Record<string, string> } = {},
) {
	return spawn(dockerBin(), buildComposeHelperArgs(context, args, options), {
		stdio: "pipe",
		detached: options.detached === true,
		env: process.env,
	});
}

/**
 * argv for a throwaway `docker:cli` container that runs a shell script with the
 * compose directory mounted writable. Used only to rewrite the project `.env`
 * after a pinned-release pull: the backend's own mount is read-only by design.
 */
export function buildPersistHelperArgs(context: ComposeContext, script: string): string[] {
	return [
		"run",
		"--rm",
		"-v",
		"/var/run/docker.sock:/var/run/docker.sock",
		"-v",
		`${context.composeDir}:${context.composeDir}`,
		"-w",
		context.composeDir,
		"--entrypoint",
		"sh",
		"docker:cli",
		"-c",
		script,
	];
}

/** Run the pin-persist script in a helper container; resolves false on failure. */
async function persistPinnedImages(
	context: ComposeContext,
	script: string,
	logger?: { error?: (obj: unknown, msg?: string) => void },
): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const helper = spawn(dockerBin(), buildPersistHelperArgs(context, script), {
			stdio: "pipe",
			env: process.env,
		});
		let stderr = "";
		helper.stdout?.on("data", (data) => appendUpdateChunk(data.toString()));
		helper.stderr?.on("data", (data) => {
			stderr += data.toString();
			appendUpdateChunk(data.toString());
		});
		helper.on("close", (code) => {
			if (code === 0) {
				resolve(true);
				return;
			}
			logger?.error?.({ code, stderr }, "failed to persist pinned image references");
			appendUpdateLog(`Could not record the new image pins (exit ${code}).`);
			resolve(false);
		});
		helper.on("error", (err) => {
			logger?.error?.({ err }, "failed to start pin-persist helper");
			appendUpdateLog(`Could not record the new image pins: ${err.message}`);
			resolve(false);
		});
	});
}

export async function performUpdate(
	logger?: {
		info?: (obj: unknown, msg?: string) => void;
		error?: (obj: unknown, msg?: string) => void;
		warn?: (msg: string) => void;
	},
	options: { targetVersion?: string | null; level?: UpdateLevel } = {},
): Promise<{
	success: boolean;
	message: string;
	/** False when no containers were recreated (e.g. the host found nothing newer). */
	started?: boolean;
}> {
	const inDocker =
		process.env.AUTO_UPDATE_FORCE_DOCKER === "true" || isDocker();

	// Fresh attempt (not already pulling/restarting): start with clean logs
	// so a retry does not mix with the previous run. Ongoing runs keep theirs.
	if (updateState.state === "idle" || updateState.state === "failed") {
		clearUpdateLogs();
	}

	// Preferred path (#437): a host-side, socket-activated update service owns
	// the operation, so the backend never needs the Docker socket. When it is
	// installed we use it even if a socket happens to be mounted.
	if (hostUpdateServiceAvailable()) {
		const level = options.level;
		const targetVersion = normalizeReleaseVersion(
			options.targetVersion ?? cachedStatus.latestVersion,
		);
		setUpdateState("pulling", "Asking the host update service to update this installation…");
		appendUpdateLog(`Host update service: ${hostUpdateSocketPath()}`);
		appendUpdateLog(
			`Target release: ${targetVersion ?? "latest"}${level ? ` (${level} level)` : ""}`,
		);
		const attempt = beginUpdateAttempt(targetVersion);
		appendUpdateLog(
			`Attempt: ${attempt?.attemptId ?? "not recorded (state dir not writable)"}`,
		);

		const result = await requestHostUpdate({
			level,
			onFrame: (frame) => {
				if (frame.phase === "pulling") setUpdateState("pulling", frame.message);
				if (frame.phase === "restarting") setUpdateState("restarting", frame.message);
				appendUpdateLog(frame.message ?? frame.phase);
			},
		});

		if (result.ok) {
			if (result.state === "up-to-date") {
				ensureUpdateStateDir();
				clearUpdateAttempt();
				setUpdateState("idle", result.message);
				appendUpdateLog(result.message);
				return { success: true, message: result.message, started: false };
			}
			// setUpdateState("restarting") records the durable attempt the next
			// process reads at boot (#393).
			setUpdateState(
				"restarting",
				result.message ||
					"Update started: the host service is recreating the panel containers.",
			);
			emitPanelUpdateState(
				"restarting",
				result.message ||
					"Update initiated by the host update service. The panel may be briefly unavailable.",
			);
			return { success: true, message: result.message };
		}

		// A broken service must not silently fall back to the socket path: the
		// operator installed it precisely to keep the backend off the daemon.
		clearUpdateAttempt();
		setUpdateState("failed", result.message);
		appendUpdateLog(`Update failed: ${result.message}`);
		return { success: false, message: result.message };
	}

	if (inDocker) {
		// No socket means no way to drive the engine. Report the deployment
		// posture rather than a docker connection error (security-audit S1-7).
		const unavailable = composeUpdateUnavailableReason();
		if (unavailable) {
			logger?.warn?.(unavailable);
			setUpdateState("failed", unavailable);
			appendUpdateLog(`Update unavailable: ${unavailable}`);
			return { success: false, message: unavailable };
		}

		const context = await resolveComposeContextAsync();
		if (!context) {
			const message =
				"Could not find docker-compose.yml. The backend was not started by Docker Compose " +
				"(no com.docker.compose.project.working_dir label) and AUTO_UPDATE_DOCKER_COMPOSE_PATH is unset.";
			logger?.error?.({ composePath: null }, message);
			setUpdateState("failed", message);
			appendUpdateLog(`Update failed: ${message}`);
			return { success: false, message };
		}

		// #454: refuse before any pin resolution, image pull or `compose up -d`.
		// The context only carries the compose files this container can see, so
		// recreating the stack from it would drop a configured-but-invisible
		// overlay — and whatever restriction it supplied — without a trace.
		// The host-update-service path above is deliberately untouched: it runs
		// on the host, where the operator's own files are visible.
		const contextError = composeContextError(context);
		if (contextError) {
			logger?.error?.(
				{
					composeFiles: context.composeFiles,
					missingFiles: context.missingFiles,
				},
				contextError,
			);
			setUpdateState("failed", contextError);
			appendUpdateLog(`Update failed: ${contextError}`);
			return { success: false, message: contextError };
		}

		const { composePath, composeFiles } = context;
		const targetVersion = normalizeReleaseVersion(
			options.targetVersion ?? cachedStatus.latestVersion,
		);

		// A versioned install pins the backend/frontend images by digest in
		// `.env`, and Compose interpolates them into the `image:` keys. Pulling
		// without overriding those values re-pulls the INSTALLED release, so the
		// Update button would silently no-op (#423). Resolve the requested
		// release's own digests and hand them to Compose instead.
		let imageOverrides: Record<string, string> = {};
		let pinPersistScript: string | null = null;
		const pinned = detectPinnedInstallation(context.composeDir);
		// `.env` is root-only on a versioned install, so fall back to the image
		// this container runs: a digest reference means the install is pinned.
		const pinnedByImage = !pinned && isDigestImageRef(await inspectSelfImageRef());
		if (pinned || pinnedByImage) {
			if (!targetVersion) {
				const message =
					"This installation pins its panel images to a release, so an in-panel update needs " +
					"a concrete target release. Update from the host instead: bash update.sh --version <tag>";
				logger?.warn?.(message);
				setUpdateState("failed", message);
				appendUpdateLog(`Update unavailable: ${message}`);
				return { success: false, message };
			}
			const resolved = await resolveReleaseImagePins(targetVersion);
			if (!resolved.ok) {
				const message = [
					`Could not resolve the immutable images for release ${targetVersion}: ${resolved.detail}.`,
					`This installation pins its images (currently ${pinned?.version ?? "an earlier release"}),`,
					`so updating from the host is the safe path: bash update.sh --version ${targetVersion}`,
				].join(" ");
				logger?.error?.({ reason: resolved.reason, detail: resolved.detail }, message);
				setUpdateState("failed", message);
				appendUpdateLog(`Update failed: ${message}`);
				return { success: false, message };
			}
			imageOverrides = imagePinEnv(resolved.refs);
			pinPersistScript = buildPinPersistScript(resolved.refs);
			appendUpdateLog(
				`Pinned release: using ${resolved.refs.backendRef} / ${resolved.refs.frontendRef}`,
			);
		}

		// Durable attempt: the next process compares its running version with
		// `targetVersion` before it reports completion (#393).
		const attempt = beginUpdateAttempt(targetVersion);

		logger?.info?.(
			{ composePath, composeFiles, targetVersion },
			"Initiating Docker-based auto-update",
		);
		setUpdateState(
			"pulling",
			"Downloading the latest Catalyst images (this can take a few minutes)…",
		);
		appendUpdateLog(`Panel update started (${new Date().toISOString()})`);
		appendUpdateLog(`Compose files (active order): ${composeFiles.join(", ")}`);
		appendUpdateLog(
			`Target release: ${targetVersion ?? "unknown (completion will require a version change)"}`,
		);
		appendUpdateLog(
			`Attempt: ${attempt?.attemptId ?? "not recorded (state dir not writable)"}`,
		);
		appendUpdateLog("$ docker compose pull");

		try {
			await new Promise<void>((resolve, reject) => {
				const pull = spawnComposeHelper(context, ["pull"], { env: imageOverrides });

				let stderr = "";

				pull.stdout?.on("data", (data) => {
					appendUpdateChunk(data.toString());
				});

				pull.stderr?.on("data", (data) => {
					const text = data.toString();
					stderr += text;
					appendUpdateChunk(text);
				});

				pull.on("close", (code) => {
					if (code === 0) {
						appendUpdateLog("Pull complete — all images are up to date.");
						resolve();
					} else {
						appendUpdateLog(`Pull failed with exit code ${code}.`);
						reject(
							new Error(
								`docker compose pull exited with code ${code}: ${stderr}`,
							),
						);
					}
				});

				pull.on("error", (err) => {
					appendUpdateLog(`Failed to start pull: ${err.message}`);
					reject(err);
				});
			});

			// Recreating this container kills in-process compose. A sibling
			// docker:cli container bind-mounts the host compose dir and survives.
			// A pinned installation records the new release's digests first, so a
			// later host-side `compose up -d` cannot revert to the old release.
			if (pinPersistScript) {
				const persisted = await persistPinnedImages(context, pinPersistScript, logger);
				if (!persisted) {
					appendUpdateLog(
						`Images are pulled but the release pin could not be updated; run update.sh --version ${targetVersion ?? "<tag>"} from the host to finish.`,
					);
				}
			}
			setUpdateState(
				"restarting",
				"Images pulled. Restarting containers — the panel will be briefly unavailable.",
			);
			appendUpdateLog("$ docker compose up -d");
			appendUpdateLog("Restarting containers — the panel will go down briefly.");
			const apply = spawnComposeHelper(context, ["up", "-d"], {
				detached: true,
				env: imageOverrides,
			});
			apply.stdout?.on("data", (data) => {
				appendUpdateChunk(data.toString());
			});
			apply.stderr?.on("data", (data) => {
				appendUpdateChunk(data.toString());
			});
			apply.unref();
			apply.on("error", (err) => {
				appendUpdateLog(`Failed to start restart helper: ${err.message}`);
				logger?.error?.({ err }, "failed to start compose apply helper");
			});

			// P1-31: mirror the state stream while this process is still alive.
			// NO `completed` event here: the compose helper is about to recreate
			// this very container, so completion can only be reported by the
			// NEXT process (see emitUpdateCompletedFromBoot below). Emitting it
			// early made the frontend close/abandon the progress modal while
			// the update was still in flight.
			emitPanelUpdateState(
				"restarting",
				"Update initiated: images pulled and containers restarting. The panel may be briefly unavailable.",
			);

			return {
				success: true,
				message:
					"Update initiated: images pulled and containers restarting. The panel may be briefly unavailable.",
			};
		} catch (error: unknown) {
			const message = formatDockerUpdateError(error);
			// Nothing was applied, so a later restart must not treat this as an
			// update that is still in flight.
			clearUpdateAttempt();
			if (logger?.error) {
				logger.error({ err: error }, "Docker update failed");
			}
			setUpdateState("failed", message);
			appendUpdateLog(`Update failed: ${message}`);
			captureSystemError({
				level: "error",
				component: "AutoUpdater",
				message,
				stack: error instanceof Error ? error.stack : undefined,
				metadata: { context: "perform_update" },
			}).catch(() => {});
			return { success: false, message };
		}
	}

	const message =
		"Direct-mode auto-update requires manual restart. Please update Catalyst manually.";
	logger?.warn?.(message);
	setUpdateState("failed", message);
	appendUpdateLog(`Update failed: ${message}`);
	return { success: false, message };
}

/**
 * One polling tick: refresh the cached status, warn when a release is
 * available and self-update when the admin opted into automatic triggers.
 */
const AUTO_TRIGGER_BACKOFF_MS = 6 * 60 * 60 * 1000;
let lastAutoTriggerFailure: { target: string; at: number } | null = null;

async function runUpdateCheck(logger?: any): Promise<UpdateStatus> {
	let status: UpdateStatus;
	try {
		status = await checkForUpdate(logger);
	} catch (err) {
		logger?.warn?.({ err }, "Update check failed");
		return cachedStatus;
	}

	if (status.updateAvailable && logger) {
		logger.warn(
			{
				currentVersion: status.currentVersion,
				latestVersion: status.latestVersion,
			},
			"A new version of Catalyst is available",
		);
	}
	if (status.updateAvailable && status.autoUpdateAutoTrigger) {
		const capability = await resolveUpdateCapability();
		// The host timer owns automation in host-both/host-timer; never compete.
		if (capability.managedByHost || !capability.canTriggerUpdate) return status;
		if (capability.updateMode === "docker-socket") {
			logger?.warn?.("Panel updates use the deprecated Docker-socket overlay; migrate with install.sh --update --auto-update=both");
		}
		const target = status.latestVersion ?? "";
		const last = lastAutoTriggerFailure;
		if (last && last.target === target && Date.now() - last.at < AUTO_TRIGGER_BACKOFF_MS) {
			return status;
		}
		performUpdate(logger, { targetVersion: status.latestVersion }).then((result) => {
			lastAutoTriggerFailure = result.success ? null : { target, at: Date.now() };
			logger?.info?.({ result }, "Auto-update triggered");
		}).catch((err) => {
			lastAutoTriggerFailure = { target, at: Date.now() };
			logger?.warn?.({ err }, "Auto-update trigger failed");
		});
	}
	return status;
}

/**
 * Start (or restart) release polling with the given cadence.
 *
 * Prefer `applyAutoUpdateScheme`, which reads the cadence from the database and
 * also stops polling when the admin disabled it. This is kept exported for
 * callers that already resolved the interval.
 */
export function scheduleUpdateCheck(intervalMs: number, logger?: any): void {
	if (checkInterval) {
		clearInterval(checkInterval);
		checkInterval = null;
	}

	cachedStatus = { ...cachedStatus, autoUpdatePolling: true };

	// Run initial check
	void runUpdateCheck(logger);

	checkInterval = setInterval(() => {
		void runUpdateCheck(logger);
	}, intervalMs);

	if (logger) {
		logger.info({ intervalMs }, "Auto-update check scheduled");
	}
}

/**
 * Reconcile release polling with the stored settings. Call on boot and after
 * an admin changes update automation, so a toggle takes effect immediately
 * instead of waiting for the next redeploy.
 */
export async function applyAutoUpdateScheme(logger?: any): Promise<UpdateStatus> {
	let settings;
	try {
		settings = await getAutoUpdateSettings();
	} catch (err) {
		logger?.warn?.({ err }, "Could not read auto-update settings");
		return cachedStatus;
	}

	if (!settings.enabled) {
		stopUpdateCheck();
		cachedStatus = {
			...cachedStatus,
			autoUpdateEnabled: false,
			autoUpdateAutoTrigger: settings.autoTrigger,
			autoUpdateIntervalMs: settings.intervalMs,
			autoUpdatePolling: false,
		};
		logger?.info?.("Auto-update is disabled");
		return cachedStatus;
	}

	scheduleUpdateCheck(settings.intervalMs, logger);
	return cachedStatus;
}

export function getUpdateStatus(): UpdateStatus {
	return cachedStatus;
}

export function stopUpdateCheck(): void {
	if (checkInterval) {
		clearInterval(checkInterval);
		checkInterval = null;
	}
	cachedStatus = { ...cachedStatus, autoUpdatePolling: false };
}
