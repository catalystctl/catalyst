import { describe, expect, it } from "vitest";
import { importPterodactylEgg } from "../utils/egg-import.js";

describe("template runtime policy import (issue #394)", () => {
	it("preserves the Catalyst runtime extension declared by an egg", () => {
		const runtime = {
			directories: ["world"],
			javaMemory: { enabled: false, xmsMb: 512 },
			eula: { enabled: false },
			steamcmd: { retryOnSelfUpdate: false, maxAttempts: 1 },
			steamCompat: { implicitDefaults: false },
		};
		const result = importPterodactylEgg({
			meta: { version: "PTDL_v2" },
			name: "Paper",
			docker_images: { java: "eclipse-temurin:21-jre" },
			startup: "java -jar server.jar",
			config: { stop: "stop" },
			scripts: { installation: { script: "echo install" } },
			variables: [],
			catalyst: { runtime },
		} as any);

		expect(result.features.runtime).toEqual(runtime);
	});

	it("ignores a non-object runtime extension", () => {
		const result = importPterodactylEgg({
			meta: { version: "PTDL_v2" },
			name: "Fabric",
			docker_images: { java: "eclipse-temurin:21-jre" },
			startup: "java -jar server.jar",
			config: { stop: "stop" },
			scripts: { installation: { script: "echo install" } },
			variables: [],
			catalyst: { runtime: "nope" },
		} as any);

		expect(result.features.runtime).toBeUndefined();
	});
});