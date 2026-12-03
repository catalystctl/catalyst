import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { templateRoutes } from '../routes/templates.js';

// A template's operator guide (issue #450) is stored on the template and
// reaches the server overview through the server's embedded template row.

let roleId = '';
let userId = '';

function makeApp() {
	const app = Fastify({ logger: false });
	app.decorate('authenticate', async (request: any) => {
		request.user = { userId, email: 'template-overview@test', username: 'template-overview', permissions: ['*'] };
	});
	app.register(templateRoutes, { prefix: '/api/templates' });
	return app;
}

async function request(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) {
	const app = makeApp();
	const response = await app.inject({ method, url, payload: body as any });
	await app.close();
	return response;
}

const baseTemplate = (name: string) => ({
	name,
	author: 'Catalyst Maintainers',
	version: '1.0.0',
	image: 'eclipse-temurin:21-jre',
	startup: 'java -jar server.jar',
	stopCommand: 'stop',
	variables: [],
	supportedPorts: [25565],
	allocatedMemoryMb: 1024,
	allocatedCpuCores: 2,
});

beforeAll(async () => {
	const tag = nanoid(8);
	const role = await prisma.role.create({ data: { name: `template-overview-role-${tag}`, permissions: ['*'] } });
	roleId = role.id;
	const user = await prisma.user.create({
		data: {
			email: `template-overview-${tag}@example.com`,
			username: `tploverview${tag}`,
			name: 'Template overview',
			emailVerified: true,
			roles: { connect: { id: role.id } },
		},
	});
	userId = user.id;
});

afterAll(async () => {
	await prisma.serverTemplate.deleteMany({ where: { name: { startsWith: 'Overview test ' } } }).catch(() => {});
	if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
	if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

describe('template operator guide (#450)', () => {
	it('stores a Markdown guide on create and serves it', async () => {
		const name = `Overview test ${nanoid(6)}`;
		const guide = '## How players join\n\n1. Turn on the **public listing**\n2. Share the address';
		const created = await request('POST', '/api/templates', { ...baseTemplate(name), overview: guide });
		expect(created.statusCode).toBe(201);
		const id = created.json().data.id;
		expect(created.json().data.overview).toBe(guide);

		const fetched = await request('GET', `/api/templates/${id}`);
		expect(fetched.statusCode).toBe(200);
		expect(fetched.json().data.overview).toBe(guide);
	});

	it('leaves the overview null when a template has no guide', async () => {
		const name = `Overview test ${nanoid(6)}`;
		const created = await request('POST', '/api/templates', baseTemplate(name));
		expect(created.statusCode).toBe(201);
		expect(created.json().data.overview).toBeNull();
	});

	it('replaces a guide on update and clears it with blank text', async () => {
		const name = `Overview test ${nanoid(6)}`;
		const created = await request('POST', '/api/templates', { ...baseTemplate(name), overview: '# First' });
		const id = created.json().data.id;

		const replaced = await request('PUT', `/api/templates/${id}`, { overview: '# Second\n\nBefore you update, create a backup.' });
		expect(replaced.statusCode).toBe(200);
		expect(replaced.json().data.overview).toBe('# Second\n\nBefore you update, create a backup.');

		// An update that does not mention the overview keeps it.
		const untouched = await request('PUT', `/api/templates/${id}`, { description: 'still here' });
		expect(untouched.json().data.overview).toBe('# Second\n\nBefore you update, create a backup.');

		const cleared = await request('PUT', `/api/templates/${id}`, { overview: '   ' });
		expect(cleared.statusCode).toBe(200);
		expect(cleared.json().data.overview).toBeNull();
	});

	it('rejects an overview that is not a string instead of failing the write', async () => {
		const name = `Overview test ${nanoid(6)}`;
		const response = await request('POST', '/api/templates', { ...baseTemplate(name), overview: { text: '# no' } });
		expect(response.statusCode).toBe(400);
		expect(await prisma.serverTemplate.findUnique({ where: { name } })).toBeNull();
	});

	it('reaches the server overview through the server payload', async () => {
		const tag = nanoid(6);
		const template = await prisma.serverTemplate.create({
			data: {
				name: `Overview test ${tag}`,
				author: 'test',
				version: '1',
				image: 'alpine:latest',
				startup: 'sleep 1',
				stopCommand: 'stop',
				supportedPorts: [],
				variables: [],
				allocatedMemoryMb: 512,
				allocatedCpuCores: 1,
				overview: '## Backups\n\nCreate a backup before updating.',
			},
		});
		const location = await prisma.location.create({ data: { name: `overview-location-${tag}` } });
		const node = await prisma.node.create({
			data: {
				name: `overview-node-${tag}`,
				locationId: location.id,
				hostname: 'overview.test',
				publicAddress: '127.0.0.1',
				secret: `overview-${tag}`,
				maxMemoryMb: 2048,
				maxCpuCores: 2,
				isOnline: true,
			},
		});
		const server = await prisma.server.create({
			data: {
				uuid: `overview-${tag}`,
				name: `Overview server ${tag}`,
				templateId: template.id,
				nodeId: node.id,
				locationId: location.id,
				ownerId: userId,
				allocatedMemoryMb: 512,
				allocatedCpuCores: 1,
				primaryPort: 25567,
			},
		});
		try {
			// The server detail route embeds the whole template row, so the tab
			// gate reads the same field the template edit form wrote.
			const detail = await prisma.server.findUnique({ where: { id: server.id }, include: { template: true } });
			expect(detail?.template?.overview).toBe('## Backups\n\nCreate a backup before updating.');
		} finally {
			await prisma.server.delete({ where: { id: server.id } }).catch(() => {});
			await prisma.node.delete({ where: { id: node.id } }).catch(() => {});
			await prisma.location.delete({ where: { id: location.id } }).catch(() => {});
		}
	});
});
