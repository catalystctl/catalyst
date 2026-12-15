/**
 * Runtime API contract test: real responses from real route plugins and the
 * shared error helpers are validated against api/openapi.json, so schema drift
 * between handlers and the published contract breaks CI.
 */
import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { taskRoutes } from '../routes/tasks.js';
import { alertRoutes } from '../routes/alerts.js';
import { templateRoutes } from '../routes/templates.js';
import { mapHttpError, sendProblem, notFoundHandler, apiError, registerProblemDetailsHook } from '../lib/http-error.js';
import { ErrorCodes } from '../shared-types.js';
import { registerApiVersioning, rewriteVersionedApiUrl } from '../lib/api-version.js';
import { responseSchema, SPEC, validate } from './openapi-spec-validator.js';

let app: FastifyInstance;
let userId: string;
let locationId: string;
let nodeId: string;
let templateId: string;
let serverId: string;
const templateIds: string[] = [];
const taskIds: string[] = [];
let alertId: string;
let alertId2: string;

function buildApp() {
	const instance = Fastify({ logger: false, rewriteUrl: (req) => rewriteVersionedApiUrl(req.url ?? '') });
	registerApiVersioning(instance);
	registerProblemDetailsHook(instance);
	instance.decorate('authenticate', async (request: any, reply: any) => {
		if (request.headers['x-test-anon']) {
			return apiError(reply, 401, ErrorCodes.UNAUTHORIZED, 'Unauthorized');
		}
		request.user = {
			userId,
			email: 'contract@example.com',
			username: 'contract',
			permissions: ['*'],
		};
	});
	instance.decorate('wsGateway', {
		pushToAdminSubscribers: () => {},
		pushToGlobalSubscribers: () => {},
		routeToClients: async () => {},
		sendToAgent: async () => true,
		requestFromAgent: async () => ({ success: true }),
	} as any);
	instance.setErrorHandler((error, request, reply) => {
		const mapped = mapHttpError(error);
		sendProblem(reply, mapped.status, mapped.code, mapped.message, {
			requestId: typeof request.id === 'string' ? request.id : undefined,
		});
	});
	instance.setNotFoundHandler(notFoundHandler);
	return instance;
}

function expectMatchesSpec(res: { statusCode: number; body: string }, method: string, specPath: string, status = res.statusCode) {
	const body = JSON.parse(res.body);
	const { mediaType, schema } = responseSchema(method, specPath, status);
	const violations = validate(body, schema, `${method} ${specPath} ${status}`);
	expect(violations).toEqual([]);
	return { body, mediaType };
}

beforeAll(async () => {
	userId = (await prisma.user.create({
		data: {
			email: `contract-${nanoid(8)}@example.com`,
			username: `contract-${nanoid(6)}`,
			name: 'Contract Tester',
			emailVerified: true,
		},
	})).id;
	locationId = (await prisma.location.create({ data: { name: `contract-loc-${nanoid(6)}` } })).id;
	nodeId = (await prisma.node.create({
		data: {
			name: `contract-node-${nanoid(6)}`,
			locationId,
			hostname: 'contract.example.com',
			publicAddress: '127.0.0.1',
			secret: `contract-secret-${nanoid(12)}`,
			maxMemoryMb: 8192,
			maxCpuCores: 4,
			isOnline: true,
		},
	})).id;
	templateId = (await prisma.serverTemplate.create({
		data: {
			name: `contract-template-${nanoid(8)}`,
			author: 'Test',
			version: '1.0.0',
			image: 'alpine:latest',
			startup: 'echo hi',
			stopCommand: 'stop',
			supportedPorts: [],
			variables: [],
			allocatedMemoryMb: 512,
			allocatedCpuCores: 1,
		},
	})).id;
	templateIds.push(templateId);
	const secondTemplate = await prisma.serverTemplate.create({
		data: {
			name: `contract-template-${nanoid(8)}`,
			author: 'Test',
			version: '1.0.0',
			image: 'alpine:latest',
			startup: 'echo hi',
			stopCommand: 'stop',
			supportedPorts: [],
			variables: [],
			allocatedMemoryMb: 512,
			allocatedCpuCores: 1,
		},
	});
	templateIds.push(secondTemplate.id);
	serverId = (await prisma.server.create({
		data: {
			uuid: `contract-${nanoid(12)}`,
			name: `contract-server-${nanoid(8)}`,
			templateId,
			nodeId,
			locationId,
			ownerId: userId,
			allocatedMemoryMb: 512,
			allocatedCpuCores: 1,
			allocatedDiskMb: 2048,
			primaryPort: 28300,
			portBindings: {},
			networkMode: 'bridge',
			environment: {},
		},
	})).id;
	for (let i = 0; i < 3; i++) {
		const task = await prisma.scheduledTask.create({
			data: { serverId, name: `contract-task-${i}`, action: 'restart', schedule: '0 3 * * *', payload: {} },
		});
		taskIds.push(task.id);
	}
	for (const i of [0, 1]) {
		const alert = await prisma.alert.create({
			data: {
				userId,
				serverId,
				type: 'custom',
				severity: 'warning',
				title: `Contract alert ${i}`,
				message: 'Contract test',
				metadata: {},
			},
		});
		if (i === 0) alertId = alert.id;
		else alertId2 = alert.id;
	}
	for (let i = 0; i < 3; i++) {
		await prisma.alertDelivery.create({
			data: { alertId, channel: 'email', target: `contract-${i}@example.com` },
		});
	}

	app = buildApp();
	await app.register(taskRoutes, { prefix: '/api/servers' });
	await app.register(alertRoutes, { prefix: '/api' });
	await app.register(templateRoutes, { prefix: '/api/templates' });
	await app.ready();
});

afterAll(async () => {
	await app?.close().catch(() => {});
	await prisma.alertDelivery.deleteMany({ where: { alertId: { in: [alertId, alertId2].filter(Boolean) } } }).catch(() => {});
	await prisma.alert.deleteMany({ where: { id: { in: [alertId, alertId2].filter(Boolean) } } }).catch(() => {});
	await prisma.scheduledTask.deleteMany({ where: { id: { in: taskIds } } }).catch(() => {});
	await prisma.server.deleteMany({ where: { id: serverId } }).catch(() => {});
	await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {});
	await prisma.serverTemplate.deleteMany({ where: { id: { in: templateIds } } }).catch(() => {});
	await prisma.node.deleteMany({ where: { id: nodeId } }).catch(() => {});
	await prisma.location.deleteMany({ where: { id: locationId } }).catch(() => {});
});

describe('live responses match api/openapi.json', () => {
	it('validates a paginated task list and its /api/v1 alias', async () => {
		const specPath = '/api/v1/servers/{serverId}/tasks';
		const res = await app.inject({ method: 'GET', url: `/api/v1/servers/${serverId}/tasks?page=1&limit=2` });
		expect(res.statusCode).toBe(200);
		const { body } = expectMatchesSpec(res, 'GET', specPath, 200);
		expect(body.tasks).toHaveLength(2);
		expect(body.pagination).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2 });

		const legacy = await app.inject({ method: 'GET', url: `/api/servers/${serverId}/tasks?limit=1` });
		expect(legacy.statusCode).toBe(200);
		expect(legacy.headers.deprecation).toBe('true');
		expect(legacy.headers.sunset).toBeTruthy();
		expect(String(legacy.headers.link)).toContain(`</api/v1/servers/${serverId}/tasks>`);
		const aliasBody = expectMatchesSpec(legacy, 'GET', '/api/servers/{serverId}/tasks', 200).body;
		expect(aliasBody.pagination).toMatchObject({ page: 1, limit: 1, total: 3, totalPages: 3 });
	});

	it('rejects invalid pagination with a 400 problem response, never NaN/500', async () => {
		const res = await app.inject({ method: 'GET', url: `/api/v1/servers/${serverId}/tasks?page=abc` });
		expect(res.statusCode).toBe(400);
		expect(String(res.headers['content-type'])).toContain('application/problem+json');
		const { body } = expectMatchesSpec(res, 'GET', '/api/v1/servers/{serverId}/tasks', 400);
		expect(body).toMatchObject({
			type: 'https://catalyst.dev/problems/VALIDATION_ERROR',
			status: 400,
			code: 'VALIDATION_ERROR',
		});
		expect(typeof body.title).toBe('string');
		expect(typeof body.detail).toBe('string');
		expect(body.error).toBe(body.detail);

		for (const url of [
			`/api/v1/servers/${serverId}/tasks?limit=101`,
			`/api/v1/servers/${serverId}/tasks?limit=0`,
			`/api/v1/servers/${serverId}/tasks?page=-1`,
		]) {
			const bad = await app.inject({ method: 'GET', url });
			expect(bad.statusCode, url).toBe(400);
			expect(JSON.parse(bad.body).code).toBe('VALIDATION_ERROR');
		}
	});

	it('validates alert list and delivery pagination responses', async () => {
		const list = await app.inject({ method: 'GET', url: '/api/v1/alerts?page=1&limit=1' });
		expect(list.statusCode).toBe(200);
		const { body } = expectMatchesSpec(list, 'GET', '/api/v1/alerts', 200);
		expect(body.alerts).toHaveLength(1);
		expect(body.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });

		const deliveries = await app.inject({ method: 'GET', url: `/api/v1/alerts/${alertId}/deliveries?page=1&limit=2` });
		expect(deliveries.statusCode).toBe(200);
		const deliveryBody = expectMatchesSpec(deliveries, 'GET', '/api/v1/alerts/{alertId}/deliveries', 200).body;
		expect(deliveryBody.deliveries).toHaveLength(2);
		expect(deliveryBody.pagination).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2 });
	});

	it('validates the paginated templates envelope and caps the list', async () => {
		const res = await app.inject({ method: 'GET', url: '/api/v1/templates?page=1&limit=1' });
		expect(res.statusCode).toBe(200);
		const { body } = expectMatchesSpec(res, 'GET', '/api/v1/templates', 200);
		expect(body.success).toBe(true);
		expect(body.data).toHaveLength(1);
		expect(body.pagination.limit).toBe(1);
		expect(body.pagination.total).toBeGreaterThanOrEqual(2);

		const invalid = await app.inject({ method: 'GET', url: '/api/v1/templates?limit=101' });
		expect(invalid.statusCode).toBe(400);
		expectMatchesSpec(invalid, 'GET', '/api/v1/templates', 400);
	});

	it('validates 401, 404 and unknown-route problem responses against the spec', async () => {
		const anon = await app.inject({
			method: 'GET',
			url: `/api/v1/servers/${serverId}/tasks`,
			headers: { 'x-test-anon': 'true' },
		});
		expect(anon.statusCode).toBe(401);
		expect(String(anon.headers['content-type'])).toContain('application/problem+json');
		expectMatchesSpec(anon, 'GET', '/api/v1/servers/{serverId}/tasks', 401);

		const missingServer = await app.inject({ method: 'GET', url: '/api/v1/servers/cmissingcontract00000000/tasks' });
		expect(missingServer.statusCode).toBe(404);
		const notFound = expectMatchesSpec(missingServer, 'GET', '/api/v1/servers/{serverId}/tasks', 404).body;
		expect(notFound.status).toBe(404);
		expect(notFound.type).toMatch(/^https:\/\/catalyst\.dev\/problems\//);

		const unknown = await app.inject({ method: 'GET', url: '/api/v1/no-such-route' });
		expect(unknown.statusCode).toBe(404);
		expect(String(unknown.headers['content-type'])).toContain('application/problem+json');
		const unknownBody = JSON.parse(unknown.body);
		expect(unknownBody).toMatchObject({
			type: 'https://catalyst.dev/problems/NOT_FOUND',
			status: 404,
			code: 'NOT_FOUND',
			error: 'Not Found',
		});
		expect(validate(unknownBody, SPEC.components.schemas.Problem)).toEqual([]);
	});
});
