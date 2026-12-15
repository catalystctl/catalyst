import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIsolatedDispatcher, serializeIsolatedRequest } from '../runtime/isolated-context.js';
import { PluginLoader } from '../loader.js';
import { DISCLAIMER_VERSION } from '../safety.js';

/**
 * Issue #448: isolated plugins may only touch the panel through the host's
 * permission-checked context. The dispatcher is the single entry point, so
 * these tests pin what it can reach and what it refuses.
 */

const dirs: string[] = [];

function fakeContext() {
	const registered: Record<string, any> = {};
	const context: any = {
		manifest: { name: 'iso' },
		db: {
			servers: {
				findMany: async (args: any) => [{ id: 's1', args }],
			},
		},
		registerRoute: (options: any) => {
			registered.route = options;
		},
		onWebSocketMessage: (type: string, handler: any) => {
			registered.ws = { type, handler };
		},
		scheduleTask: (cron: string, handler: any) => {
			registered.task = { cron, handler };
		},
		on: (event: string, handler: any) => {
			registered.event = { event, handler };
		},
		exposeApi: (name: string, handler: any) => {
			registered.api = { name, handler };
		},
		getConfig: (key: string) => `value:${key}`,
	};
	return { context, registered };
}

function fakeHost() {
	const invocations: Array<{ handlerId: string; args: unknown[] }> = [];
	return {
		invocations,
		host: {
			invoke: async (handlerId: string, args: unknown[]) => {
				invocations.push({ handlerId, args });
				return { status: 201, headers: { 'x-iso': '1' }, body: { ok: true }, sent: true };
			},
		} as any,
	};
}

describe('isolated plugin dispatcher', () => {
	it('forwards data calls to the real context', async () => {
		const { context } = fakeContext();
		const dispatch = createIsolatedDispatcher({ context, hostRef: { current: null } });
		await expect(dispatch('db.servers.findMany', [{ where: { id: 's1' } }])).resolves.toEqual([
			{ id: 's1', args: { where: { id: 's1' } } },
		]);
		await expect(dispatch('getConfig', ['motd'])).resolves.toBe('value:motd');
	});

	it('refuses prototype and unknown paths', async () => {
		const { context } = fakeContext();
		const dispatch = createIsolatedDispatcher({ context, hostRef: { current: null } });
		await expect(dispatch('__proto__', [])).rejects.toThrow(/not allowed/);
		await expect(dispatch('db.constructor', [])).rejects.toThrow(/not allowed/);
		await expect(dispatch('nope.missing', [])).rejects.toThrow(/not available/);
		await expect(dispatch('manifest', [])).rejects.toThrow(/not callable/);
	});

	it('keeps route handlers in the worker and applies their reply', async () => {
		const { context, registered } = fakeContext();
		const { host, invocations } = fakeHost();
		const dispatch = createIsolatedDispatcher({ context, hostRef: { current: host } });

		await dispatch('registerRoute', [{ method: 'GET', url: '/ping', handlerId: 'h1' }]);
		expect(registered.route).toBeTruthy();
		expect(typeof registered.route.handler).toBe('function');
		// The handler function never crosses the boundary.
		expect(registered.route.handlerId).toBe('h1');

		const reply = {
			statusCode: 200,
			headers: {} as Record<string, string>,
			body: undefined as unknown,
			sent: false,
			status(code: number) {
				this.statusCode = code;
				return this;
			},
			header(name: string, value: string) {
				this.headers[name] = value;
				return this;
			},
			send(body: unknown) {
				this.body = body;
				this.sent = true;
				return this;
			},
		};
		const request: any = { method: 'GET', url: '/ping', params: {}, query: {}, headers: {}, user: { userId: 'u1' } };
		await registered.route.handler(request, reply);

		expect(invocations).toHaveLength(1);
		expect(invocations[0].handlerId).toBe('h1');
		expect(invocations[0].args[0]).toEqual(serializeIsolatedRequest(request));
		expect(reply.statusCode).toBe(201);
		expect(reply.headers['x-iso']).toBe('1');
		expect(reply.body).toEqual({ ok: true });
	});

	it('rejects an invalid handler id when the callback fires', async () => {
		const { context, registered } = fakeContext();
		const { host, invocations } = fakeHost();
		const dispatch = createIsolatedDispatcher({ context, hostRef: { current: host } });
		await dispatch('on', ['evt', { handlerId: 'constructor' }]);
		expect(registered.event.event).toBe('evt');
		await expect(registered.event.handler({ any: 'data' })).rejects.toThrow(/Invalid isolated handler id/);
		expect(invocations).toHaveLength(0);
	});
});

describe('isolated plugin permission enforcement (end to end)', () => {
	function loader(pluginsDir: string, prisma: any) {
		return new PluginLoader(
			pluginsDir,
			prisma,
			pino({ level: 'silent' }),
			{} as any,
			{ authenticate: vi.fn() } as any,
			{ hotReload: false },
		);
	}

	function consentedDeps(permissions: string[]) {
		return {
			plugin: {
				findUnique: async () => ({
					config: {},
					enabled: true,
					grantedPermissions: null,
					version: '1.0.0',
					safetyAcceptedAt: new Date(),
					safetyDisclaimerVersion: DISCLAIMER_VERSION,
					safetyAcceptedPluginVersion: '1.0.0',
					safetyAcceptedPermissions: permissions,
				}),
				upsert: async () => ({}),
				update: async () => ({}),
			},
			panelIdentity: {
				findUnique: async () => ({ installId: 'inst_test' }),
				create: async () => ({}),
			},
			systemError: { create: async () => ({}) },
		} as any;
	}

	afterEach(async () => {
		await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	});

	it('denies a database read the manifest did not declare', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'catalyst-isolated-perm-'));
		dirs.push(root);
		const pluginDir = path.join(root, 'test-plugin');
		await mkdir(pluginDir);
		await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({
			name: 'test-plugin',
			version: '1.0.0',
			displayName: 'Test plugin',
			description: 'Test plugin',
			author: 'Tests',
			catalystVersion: '>=1.0.0',
			permissions: [],
			runtime: 'isolated',
			backend: { entry: 'backend.mjs' },
		}));
		await writeFile(
			path.join(pluginDir, 'backend.mjs'),
			`export default { onLoad: async (ctx) => { await ctx.db.servers.findMany(); } };`,
		);

		const instance = loader(root, consentedDeps([]));
		await instance.loadPlugin(pluginDir);

		const row = (instance as any).registry.get('test-plugin');
		expect(row.status).toBe('error');
		expect(String(row.error?.message ?? '')).toMatch(/Permission denied: servers access not declared/);
	});
});
