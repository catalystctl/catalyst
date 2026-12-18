/**
 * SFTP token mutations (rotate, permanent create/rotate, single revoke, revoke
 * all) must emit a server-scoped `sftp_tokens_changed` event via
 * routeToClients so open SFTP tabs invalidate their connection-info and token
 * list caches without polling. Failures must emit nothing.
 */
import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { sftpRoutes } from '../routes/sftp.js';
import {
	generateSftpToken,
	revokeAllSftpTokensForServer,
} from '../services/sftp-token-manager.js';

const { settingState } = vi.hoisted(() => ({
	settingState: { enabled: true },
}));

vi.mock('../services/mailer.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../services/mailer.js')>();
	return {
		...actual,
		getSecuritySettings: async () => ({
			...actual.DEFAULT_SECURITY_SETTINGS,
			sftpPermanentTokensEnabled: settingState.enabled,
		}),
	};
});

const testName = `sftp-sse-${nanoid(8)}`;
const routed: Array<{ serverId: string; message: Record<string, unknown> }> = [];
let app: FastifyInstance;
let ownerId = '';
let outsiderId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
let serverId = '';
let currentUserId = '';

function buildApp(): FastifyInstance {
	const instance = Fastify({ logger: false });
	instance.decorate('authenticate', async (request: { user?: Record<string, unknown> }) => {
		request.user = {
			userId: currentUserId,
			email: `${testName}@example.com`,
			username: testName,
			permissions: ['file.read', 'file.write', 'server.update'],
		};
	});
	instance.decorate('wsGateway', {
		pushToAdminSubscribers: () => {},
		pushToGlobalSubscribers: async () => {},
		routeToClients: async (targetServerId: string, message: Record<string, unknown>) => {
			routed.push({ serverId: targetServerId, message });
		},
	} as never);
	instance.register(sftpRoutes);
	return instance;
}

beforeAll(async () => {
	const owner = await prisma.user.create({
		data: {
			email: `${testName}-owner@example.com`,
			username: `sftpsseown${nanoid(5)}`,
			name: 'SFTP SSE owner',
			emailVerified: true,
		},
	});
	ownerId = owner.id;
	const outsider = await prisma.user.create({
		data: {
			email: `${testName}-outsider@example.com`,
			username: `sftpsseout${nanoid(5)}`,
			name: 'SFTP SSE outsider',
			emailVerified: true,
		},
	});
	outsiderId = outsider.id;

	const location = await prisma.location.create({
		data: { name: `${testName}-location` },
	});
	locationId = location.id;

	const node = await prisma.node.create({
		data: {
			name: `${testName}-node`,
			locationId,
			hostname: 'sftp-sse.example.com',
			publicAddress: '10.99.0.12',
			secret: `sftp-sse-${nanoid(16)}`,
			maxMemoryMb: 1_000_000,
			maxCpuCores: 1024,
			isOnline: true,
		},
	});
	nodeId = node.id;

	const template = await prisma.serverTemplate.create({
		data: {
			name: `${testName}-template`,
			author: 'Test',
			version: '1.0.0',
			image: 'alpine:latest',
			images: [{ name: 'main', image: 'alpine:latest' }],
			startup: 'echo template',
			stopCommand: 'stop',
			supportedPorts: [25565],
			variables: [],
			allocatedMemoryMb: 1024,
			allocatedCpuCores: 1,
		},
	});
	templateId = template.id;

	const server = await prisma.server.create({
		data: {
			name: `${testName}-server`,
			uuid: `uuid-${nanoid(12)}`,
			templateId,
			nodeId,
			locationId,
			ownerId,
			allocatedMemoryMb: 1024,
			allocatedCpuCores: 1,
			allocatedDiskMb: 10240,
			primaryPort: 25577,
			networkMode: 'bridge',
			environment: {},
		},
	});
	serverId = server.id;

	currentUserId = ownerId;
	app = buildApp();
	await app.ready();
});

beforeEach(() => {
	routed.length = 0;
	settingState.enabled = true;
});

afterAll(async () => {
	if (app) await app.close();
	if (serverId) await revokeAllSftpTokensForServer(serverId).catch(() => {});
	if (serverId) {
		await prisma.sftpPermanentToken.deleteMany({ where: { serverId } }).catch(() => {});
		await prisma.server.delete({ where: { id: serverId } }).catch(() => {});
	}
	if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
	if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
	if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
	if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {});
	if (outsiderId) await prisma.user.delete({ where: { id: outsiderId } }).catch(() => {});
});

function expectSftpTokensChanged(serverIdArg: string) {
	const call = routed.find(
		(r) =>
			r.serverId === serverIdArg &&
			r.message.type === 'sftp_tokens_changed',
	);
	expect(call, 'expected a sftp_tokens_changed routeToClients call').toBeTruthy();
	expect(call!.message).toMatchObject({
		type: 'sftp_tokens_changed',
		serverId: serverIdArg,
	});
	expect(typeof call!.message.timestamp).toBe('number');
}

describe('SFTP token SSE emissions', () => {
	it('rotate-token emits sftp_tokens_changed for the server', async () => {
		const res = await app.inject({
			method: 'POST',
			url: '/api/sftp/rotate-token',
			payload: { serverId, ttlMs: 5 * 60 * 1000 },
		});
		expect(res.statusCode, res.body).toBe(200);
		expectSftpTokensChanged(serverId);
	});

	it('permanent-token create/rotate emits sftp_tokens_changed for the server', async () => {
		const res = await app.inject({
			method: 'POST',
			url: '/api/sftp/permanent-token',
			payload: { serverId },
		});
		expect(res.statusCode, res.body).toBe(200);
		expectSftpTokensChanged(serverId);
	});

	it('revoking a single user token emits sftp_tokens_changed', async () => {
		generateSftpToken(ownerId, serverId);
		const res = await app.inject({
			method: 'DELETE',
			url: `/api/sftp/tokens/${ownerId}?serverId=${serverId}`,
		});
		expect(res.statusCode, res.body).toBe(200);
		expectSftpTokensChanged(serverId);
	});

	it('revoking all tokens emits sftp_tokens_changed', async () => {
		generateSftpToken(ownerId, serverId);
		const res = await app.inject({
			method: 'DELETE',
			url: `/api/sftp/tokens?serverId=${serverId}`,
		});
		expect(res.statusCode, res.body).toBe(200);
		expectSftpTokensChanged(serverId);
	});

	it('does not emit on failed token mutations', async () => {
		const missingServer = await app.inject({
			method: 'POST',
			url: '/api/sftp/rotate-token',
			payload: { serverId: `cmissing${nanoid(8)}` },
		});
		expect(missingServer.statusCode).toBe(404);

		const missingToken = await app.inject({
			method: 'DELETE',
			url: `/api/sftp/tokens/${outsiderId}?serverId=${serverId}`,
		});
		expect(missingToken.statusCode).toBe(404);

		settingState.enabled = false;
		const disabledPermanent = await app.inject({
			method: 'POST',
			url: '/api/sftp/permanent-token',
			payload: { serverId },
		});
		expect(disabledPermanent.statusCode).toBe(403);
		settingState.enabled = true;

		expect(routed.filter((r) => r.message.type === 'sftp_tokens_changed')).toHaveLength(0);
	});
});
