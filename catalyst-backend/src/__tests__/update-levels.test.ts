import { describe, expect, it } from "vitest";
import { computeReleaseTargets, parseReleaseTag } from "../lib/update-levels.js";

const rel = (tag_name: string, extra: Record<string, unknown> = {}) => ({
	tag_name,
	draft: false,
	prerelease: false,
	...extra,
});

describe("parseReleaseTag", () => {
	it("accepts bare and v-prefixed semver tags", () => {
		expect(parseReleaseTag("v1.98.2")).toMatchObject({ tag: "v1.98.2", version: "1.98.2" });
		expect(parseReleaseTag("1.98.2")).toMatchObject({ tag: "1.98.2", version: "1.98.2" });
		expect(parseReleaseTag(" v1.0.0 ")).toMatchObject({ tag: "v1.0.0", version: "1.0.0" });
	});

	it("rejects non-semver tags and non-strings", () => {
		expect(parseReleaseTag("nightly")).toBeNull();
		expect(parseReleaseTag("v1.2")).toBeNull();
		expect(parseReleaseTag("v1.2.3-beta.1")).toBeNull();
		expect(parseReleaseTag(null)).toBeNull();
		expect(parseReleaseTag(42)).toBeNull();
	});
});

describe("computeReleaseTargets", () => {
	const releases = [
		rel("v2.1.0"),
		rel("v2.0.0"),
		rel("v1.99.2"),
		rel("v1.98.3"),
		rel("v1.98.2"),
		rel("v1.97.0"),
		rel("v3.0.0-beta.1", { prerelease: true }),
		rel("v9.9.9", { draft: true }),
		rel("nightly"),
	];

	it("picks the newest stable release and each level target", () => {
		const { latestVersion, targets } = computeReleaseTargets("1.98.1", releases);
		expect(latestVersion).toBe("v2.1.0");
		expect(targets).toEqual({
			patch: "v1.98.3",
			minor: "v1.99.2",
			major: "v2.1.0",
		});
	});

	it("returns null targets when running the newest release", () => {
		const { latestVersion, targets } = computeReleaseTargets("2.1.0", releases);
		expect(latestVersion).toBe("v2.1.0");
		expect(targets).toEqual({ patch: null, minor: null, major: null });
	});

	it("never offers a target that is not strictly newer", () => {
		const { targets } = computeReleaseTargets("1.98.2", [
			rel("v1.98.2"),
			rel("v1.98.1"),
		]);
		expect(targets).toEqual({ patch: null, minor: null, major: null });
	});

	it("ignores drafts, prereleases and non-semver tags", () => {
		const { latestVersion, targets } = computeReleaseTargets("1.98.1", [
			rel("v9.9.9", { draft: true }),
			rel("v8.8.8", { prerelease: true }),
			rel("v7.7.7-beta", {}),
			rel("nightly"),
			rel("v1.98.2"),
		]);
		expect(latestVersion).toBe("v1.98.2");
		expect(targets).toEqual({
			patch: "v1.98.2",
			minor: "v1.98.2",
			major: "v1.98.2",
		});
	});

	it("keeps the patch target inside the current major.minor line", () => {
		const { targets } = computeReleaseTargets("1.98.1", [
			rel("v1.100.0"),
			rel("v1.99.0"),
			rel("v2.0.0"),
		]);
		expect(targets).toEqual({ patch: null, minor: "v1.100.0", major: "v2.0.0" });
	});

	it("handles a non-array payload without offering anything", () => {
		expect(computeReleaseTargets("1.0.0", { message: "nope" })).toEqual({
			latestVersion: null,
			targets: { patch: null, minor: null, major: null },
		});
		expect(computeReleaseTargets("1.0.0", null)).toEqual({
			latestVersion: null,
			targets: { patch: null, minor: null, major: null },
		});
	});

	it("reports latestVersion but no targets for an unknown current version", () => {
		expect(computeReleaseTargets("unknown", [rel("v1.2.3")])).toEqual({
			latestVersion: "v1.2.3",
			targets: { patch: null, minor: null, major: null },
		});
	});
});
