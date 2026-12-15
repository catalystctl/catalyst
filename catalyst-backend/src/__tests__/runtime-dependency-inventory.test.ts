/**
 * Runtime dependency inventory guard for GHSA-37g9-w4hg-h9qr.
 *
 * `ws` < 8.23.0 lets an established peer exhaust memory through unbounded
 * automatic pong replies. The panel registers @fastify/websocket with the
 * default auto-pong behaviour (server.ts), and `maxPayload` only bounds
 * incoming messages — it does not bound queued pong replies — so the shipped
 * runtime must carry a patched ws.
 *
 * This checks both halves of the runtime inventory:
 *   - the ws copy the backend actually resolves through @fastify/websocket;
 *   - every ws version recorded in pnpm-workspace.yaml / pnpm-lock.yaml, so a
 *     stale override or a second vulnerable transitive copy fails CI.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIN_WS_VERSION = '8.23.0';
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function parseVersion(version: string): [number, number, number] {
	const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (!match) throw new Error(`Unparseable dependency version: ${version}`);
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeast(version: string, minimum: string): boolean {
	const actual = parseVersion(version);
	const floor = parseVersion(minimum);
	for (let i = 0; i < 3; i++) {
		if (actual[i] !== floor[i]) return actual[i] > floor[i];
	}
	return true;
}

function runtimeWsVersion(): string {
	// Resolve ws from @fastify/websocket's own location so this follows the
	// production dependency chain rather than a hoisted test-only copy.
	const require = createRequire(import.meta.url);
	const fastifyWebsocketEntry = require.resolve('@fastify/websocket');
	const runtimeRequire = createRequire(fastifyWebsocketEntry);
	const pkg = runtimeRequire('ws/package.json') as { version?: string };
	if (!pkg.version) throw new Error('ws package.json has no version');
	return pkg.version;
}

function lockedWsVersions(): string[] {
	const lockfile = readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8');
	const versions = new Set<string>();
	for (const match of lockfile.matchAll(/^\s*ws:\s*(\d+\.\d+\.\d+)\s*$/gm)) {
		versions.add(match[1]);
	}
	for (const match of lockfile.matchAll(/^\s*ws@(\d+\.\d+\.\d+):/gm)) {
		versions.add(match[1]);
	}
	return [...versions];
}

describe('runtime dependency inventory', () => {
	it(`resolves ws >= ${MIN_WS_VERSION} through @fastify/websocket`, () => {
		expect(isAtLeast(runtimeWsVersion(), MIN_WS_VERSION)).toBe(true);
	});

	it(`pins the workspace override to ws >= ${MIN_WS_VERSION}`, () => {
		const workspace = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
		// The override is a range (so Dependabot can move within 8.x); its
		// replacement floor must be at least the patched version.
		const override = /^\s{2}'?ws@[^:]+'?:\s*'?>=\s*(\d+\.\d+\.\d+)/m.exec(workspace)?.[1];
		expect(override).toBeDefined();
		expect(isAtLeast(override as string, MIN_WS_VERSION)).toBe(true);
	});

	it(`records only ws >= ${MIN_WS_VERSION} in the lockfile`, () => {
		const versions = lockedWsVersions();
		expect(versions.length).toBeGreaterThan(0);
		for (const version of versions) {
			expect(isAtLeast(version, MIN_WS_VERSION)).toBe(true);
		}
	});
});