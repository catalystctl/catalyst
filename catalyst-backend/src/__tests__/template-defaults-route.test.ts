import 'dotenv/config';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { templateRoutes } from '../routes/templates.js';
import { CATALYST_TEMPLATES_REPO, DEFAULT_EGGS_REPO } from '../lib/template-defaults.js';

// "Current Defaults" (issue #451): one import for the templates the panel
// recommends; a Catalyst-maintained version where one exists, the upstream
// Pterodactyl egg the repository designates otherwise, with the source
// reported per entry. GitHub is stubbed: no test may touch the network.

let roleId = '';
let userId = '';
const createdNames: string[] = [];

function makeApp() {
	const app = Fastify({ logger: false });
	app.decorate('authenticate', async (request: any) => {
		request.user = { userId, email: 'template-defaults@test', username: 'template-defaults', permissions: ['*'] };
	});
	app.register(templateRoutes, { prefix: '/api/templates' });
	return app;
}

function egg(name: string) {
	return {
		meta: { version: 'PTDL_v2' },
		name,
		author: 'test@example.com',
		description: `${name} test egg`,
		startup: './server --port {{SERVER_PORT}}',
		docker_images: { Vanilla: 'ghcr.io/pterodactyl/yolks:java_17' },
		config: { stop: '^C' },
		scripts: {
			installation: {
				script: '#!/bin/bash\necho hello',
				container: 'ghcr.io/pterodactyl/installers:alpine',
				entrypoint: 'bash',
			},
		},
		variables: [
			{
				name: 'Server Port',
				description: 'The port',
				env_variable: 'SERVER_PORT',
				default_value: '25565',
				user_viewable: true,
				user_editable: true,
				rules: 'required|integer',
				field_type: 'number',
			},
		],
	};
}

type RepoTree = { path: string; content?: string };

/** Stub GitHub: the tree API and raw file endpoints for the given repos. */
function stubGithub(repos: Record<string, RepoTree[]>) {
	const fetchMock = vi.fn(async (input: any) => {
		const url = new URL(String(input));
		if (url.hostname === 'api.github.com') {
			const match = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees\//);
			const repo = match?.[1] ?? '';
			if (!repos[repo]) {
				return { ok: false, status: 404, json: async () => ({}) } as any;
			}
			return {
				ok: true,
				status: 200,
				json: async () => ({ tree: repos[repo].map((f) => ({ type: 'blob', path: f.path })) }),
			} as any;
		}
		if (url.hostname === 'raw.githubusercontent.com') {
			// /<owner>/<repo>/<branch>/<path>
			const [, owner, repoName, , ...rest] = url.pathname.split('/');
			const repo = `${owner}/${repoName}`;
			const path = decodeURIComponent(rest.join('/'));
			const file = repos[repo]?.find((f) => f.path === path);
			if (!file || file.content === undefined) {
				return { ok: false, status: 404, text: async () => '', json: async () => ({}) } as any;
			}
			return {
				ok: true,
				status: 200,
				text: async () => file.content,
				json: async () => JSON.parse(file.content as string),
			} as any;
		}
		throw new Error(`unexpected fetch: ${url.href}`);
	});
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

async function importDefaults(body: Record<string, unknown> = {}) {
	const app = makeApp();
	const response = await app.inject({ method: 'POST', url: '/api/templates/import-defaults', payload: body });
	await app.close();
	const json = response.json();
	for (const entry of json.data?.importedEntries ?? []) createdNames.push(entry.name);
	return { status: response.statusCode, body: json };
}

beforeAll(async () => {
	const tag = nanoid(8);
	const role = await prisma.role.create({ data: { name: `template-defaults-role-${tag}`, permissions: ['*'] } });
	roleId = role.id;
	const user = await prisma.user.create({
		data: {
			email: `template-defaults-${tag}@example.com`,
			username: `tpldefaults${tag}`,
			name: 'Template defaults',
			emailVerified: true,
			roles: { connect: { id: role.id } },
		},
	});
	userId = user.id;
});

afterEach(async () => {
	vi.unstubAllGlobals();
	if (createdNames.length) {
		await prisma.serverTemplate.deleteMany({ where: { name: { in: createdNames.splice(0) } } }).catch(() => {});
	}
});

afterAll(async () => {
	if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
	if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

describe('POST /api/templates/import-defaults (#451)', () => {
	it('imports the Catalyst-maintained set when the repository has no manifest', async () => {
		const tag = nanoid(5);
		const catalystName = `Defaults Catalyst ${tag}`;
		stubGithub({
			[CATALYST_TEMPLATES_REPO]: [
				{ path: 'README.md', content: '# Templates' },
				{ path: `games/sandbox/fabric-${tag}/egg-fabric.json`, content: JSON.stringify(egg(catalystName)) },
				{ path: `games/sandbox/fabric-${tag}/README.md`, content: '## How players join\n\nShare the address.' },
				{ path: 'games/sandbox/notes.md', content: 'not an egg' },
			],
			[DEFAULT_EGGS_REPO]: [],
		});

		const { status, body } = await importDefaults();
		expect(status).toBe(200);
		expect(body.data).toMatchObject({ total: 1, imported: 1, skipped: 0, failed: 0 });
		expect(body.data.importedEntries).toEqual([
			{ name: catalystName, source: 'catalyst', path: `games/sandbox/fabric-${tag}/egg-fabric.json` },
		]);

		const stored = await prisma.serverTemplate.findUnique({ where: { name: catalystName } });
		expect(stored?.overview).toBe('## How players join\n\nShare the address.');
	});

	it('uses the Pterodactyl egg a manifest designates and reports each source', async () => {
		const tag = nanoid(5);
		const catalystName = `Defaults Manifest Catalyst ${tag}`;
		const pteroName = `Defaults Manifest Ptero ${tag}`;
		stubGithub({
			[CATALYST_TEMPLATES_REPO]: [
				{
					path: 'templates.json',
					content: JSON.stringify({
						version: 1,
						defaults: [
							{ source: 'catalyst', path: `games/survival/valheim-${tag}/egg-valheim-catalyst.json` },
							{ source: 'pterodactyl', path: `games/sandbox/fabric-${tag}/egg-fabric.json` },
						],
					}),
				},
				{ path: `games/survival/valheim-${tag}/egg-valheim-catalyst.json`, content: JSON.stringify(egg(catalystName)) },
			],
			[DEFAULT_EGGS_REPO]: [
				{ path: `games/sandbox/fabric-${tag}/egg-fabric.json`, content: JSON.stringify(egg(pteroName)) },
				{ path: 'minecraft/java/paper/egg-paper.json', content: JSON.stringify(egg(`Defaults Unlisted ${tag}`)) },
			],
		});

		const { status, body } = await importDefaults();
		expect(status).toBe(200);
		expect(body.data).toMatchObject({ total: 2, imported: 2, failed: 0 });
		expect(body.data.importedEntries).toEqual([
			{ name: catalystName, source: 'catalyst', path: `games/survival/valheim-${tag}/egg-valheim-catalyst.json` },
			{ name: pteroName, source: 'pterodactyl', path: `games/sandbox/fabric-${tag}/egg-fabric.json` },
		]);
	});

	it('skips an entry that already exists and reports it as skipped', async () => {
		const tag = nanoid(5);
		const name = `Defaults Existing ${tag}`;
		stubGithub({
			[CATALYST_TEMPLATES_REPO]: [
				{ path: `games/sandbox/fabric-${tag}/egg-fabric.json`, content: JSON.stringify(egg(name)) },
			],
			[DEFAULT_EGGS_REPO]: [],
		});
		await prisma.serverTemplate.create({
			data: {
				name,
				author: 'test',
				version: '1',
				image: 'alpine:latest',
				startup: 'sleep 1',
				stopCommand: 'stop',
				supportedPorts: [],
				variables: [],
				allocatedMemoryMb: 512,
				allocatedCpuCores: 1,
			},
		});
		createdNames.push(name);

		const { status, body } = await importDefaults();
		expect(status).toBe(200);
		expect(body.data).toMatchObject({ total: 1, imported: 0, skipped: 1 });
		expect(body.data.skippedEntries).toEqual([
			{ name, source: 'catalyst', path: `games/sandbox/fabric-${tag}/egg-fabric.json` },
		]);
	});

	it('imports Catalyst first and fills the remainder from Pterodactyl', async () => {
		const tag = nanoid(5);
		const sharedName = `Defaults Shared ${tag}`;
		const paperName = `Defaults Paper ${tag}`;
		const catalystPath = `games/sandbox/fabric-${tag}/egg-fabric.json`;
		const upstreamSharedPath = 'minecraft/java/fabric/egg-fabric.json';
		const upstreamPaperPath = 'minecraft/java/paper/egg-paper.json';
		stubGithub({
			[CATALYST_TEMPLATES_REPO]: [
				{
					path: catalystPath,
					content: JSON.stringify({ ...egg(sharedName), description: 'Catalyst version' }),
				},
			],
			[DEFAULT_EGGS_REPO]: [
				{
					path: upstreamSharedPath,
					content: JSON.stringify({ ...egg(sharedName), description: 'Upstream version' }),
				},
				{ path: upstreamPaperPath, content: JSON.stringify(egg(paperName)) },
			],
		});

		const { status, body } = await importDefaults();
		expect(status).toBe(200);
		expect(body.data).toMatchObject({ total: 3, imported: 2, skipped: 1, failed: 0 });
		expect(body.data.importedEntries).toEqual([
			{ name: sharedName, source: 'catalyst', path: catalystPath },
			{ name: paperName, source: 'pterodactyl', path: upstreamPaperPath },
		]);
		expect(body.data.skippedEntries).toEqual([
			{ name: sharedName, source: 'pterodactyl', path: upstreamSharedPath },
		]);
		const stored = await prisma.serverTemplate.findUnique({ where: { name: sharedName } });
		expect(stored?.description).toBe('Catalyst version');
	});

	it('prefers a Catalyst replacement with a trailing Catalyst name marker', async () => {
		const tag = nanoid(5);
		const upstreamName = `Defaults Enshrouded ${tag}`;
		const catalystName = `${upstreamName} (Catalyst)`;
		const catalystPath = `games/survival/enshrouded-${tag}/egg-enshrouded-catalyst.json`;
		const upstreamPath = 'enshrouded/egg-enshrouded.json';
		stubGithub({
			[CATALYST_TEMPLATES_REPO]: [
				{ path: catalystPath, content: JSON.stringify(egg(catalystName)) },
			],
			[DEFAULT_EGGS_REPO]: [
				{ path: upstreamPath, content: JSON.stringify(egg(upstreamName)) },
			],
		});

		const { status, body } = await importDefaults();
		expect(status).toBe(200);
		expect(body.data).toMatchObject({ total: 2, imported: 1, skipped: 1, failed: 0 });
		expect(body.data.importedEntries).toEqual([
			{ name: catalystName, source: 'catalyst', path: catalystPath },
		]);
		expect(body.data.skippedEntries).toEqual([
			{ name: upstreamName, source: 'pterodactyl', path: upstreamPath },
		]);
		expect(await prisma.serverTemplate.findUnique({ where: { name: upstreamName } })).toBeNull();
	});

	it('reports an upstream tree failure while still importing Catalyst', async () => {
		const tag = nanoid(5);
		const name = `Defaults Catalyst Only ${tag}`;
		const catalystPath = `games/sandbox/fabric-${tag}/egg-fabric.json`;
		stubGithub({
			[CATALYST_TEMPLATES_REPO]: [
				{ path: catalystPath, content: JSON.stringify(egg(name)) },
			],
		});

		const { status, body } = await importDefaults();
		expect(status).toBe(207);
		expect(body.data).toMatchObject({ total: 2, imported: 1, failed: 1 });
		expect(body.data.failedEggs[0]).toMatchObject({
			egg: DEFAULT_EGGS_REPO,
			source: 'pterodactyl',
		});
	});

	it('reports a partial failure with 207 when one entry cannot be fetched', async () => {
		const tag = nanoid(5);
		const name = `Defaults Partial ${tag}`;
		stubGithub({
			[CATALYST_TEMPLATES_REPO]: [
				{
					path: 'templates.json',
					content: JSON.stringify({
						version: 1,
						defaults: [
							{ source: 'catalyst', path: `games/sandbox/fabric-${tag}/egg-fabric.json` },
							{ source: 'pterodactyl', path: 'games/missing/egg-missing.json' },
						],
					}),
				},
				{ path: `games/sandbox/fabric-${tag}/egg-fabric.json`, content: JSON.stringify(egg(name)) },
			],
			[DEFAULT_EGGS_REPO]: [],
		});

		const { status, body } = await importDefaults();
		expect(status).toBe(207);
		expect(body.success).toBe(false);
		expect(body.code).toBe('IMPORT_PARTIAL_FAILURE');
		expect(body.data).toMatchObject({ total: 2, imported: 1, failed: 1 });
		expect(body.data.failedEggs[0]).toMatchObject({ source: 'pterodactyl', path: 'games/missing/egg-missing.json' });
	});

	it('fails the whole import with 502 when the templates repository is unreachable', async () => {
		stubGithub({});
		const { status, body } = await importDefaults();
		expect(status).toBe(502);
		expect(body.code).toBe('IMPORT_FETCH_FAILED');
	});
});
