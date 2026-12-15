import { describe, it, expect, vi, beforeEach } from "vitest";

const execFileMock = vi.fn();

vi.mock("child_process", () => ({
	execFile: (...args: unknown[]) => execFileMock(...args),
}));

vi.mock("fs", () => ({
	default: {
		readFileSync: (p: string) => (p === "/proc/self/cgroup" ? "0::/\n" : "container-id\n"),
	},
}));

describe("F3 async cached docker inspect", () => {
	beforeEach(async () => {
		execFileMock.mockReset();
		const mod = await import("../services/docker-inspect.js");
		mod.__resetDockerInspectCache();
	});

	it("does not block the event loop while docker inspect runs", async () => {
		execFileMock.mockImplementation((_bin, _args, _opts, cb) => {
			setTimeout(() => cb(null, '{"com.docker.compose.project":"catalyst"}\n'), 60);
		});
		const mod = await import("../services/docker-inspect.js");
		let eventLoopTicked = false;
		const labelsPromise = mod.inspectDockerSelfLabels();
		setTimeout(() => {
			eventLoopTicked = true;
		}, 5);
		const labels = await labelsPromise;
		expect(labels).toEqual({ "com.docker.compose.project": "catalyst" });
		expect(eventLoopTicked).toBe(true);
		expect(execFileMock).toHaveBeenCalledTimes(1);
	});

	it("caches labels and image ref for the process lifetime", async () => {
		execFileMock.mockImplementation((_bin, args, _opts, cb) => {
			if (String(args[2]).includes("Labels")) cb(null, '{"a":"b"}\n');
			else cb(null, "ghcr.io/catalyst/catalyst:1.95.4\n");
		});
		const mod = await import("../services/docker-inspect.js");
		const [a, b] = await Promise.all([
			mod.inspectDockerSelfLabels(),
			mod.inspectDockerSelfLabels(),
		]);
		expect(a).toEqual({ a: "b" });
		expect(b).toEqual({ a: "b" });
		expect(await mod.inspectDockerSelfImageRef()).toBe("ghcr.io/catalyst/catalyst:1.95.4");
		expect(await mod.inspectDockerSelfImageRef()).toBe("ghcr.io/catalyst/catalyst:1.95.4");
		expect(execFileMock).toHaveBeenCalledTimes(2);
	});
});
