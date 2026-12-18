/**
 * revokeSftpTokensForUser must emit a server-scoped sftp_tokens_changed event
 * (via routeToClients) for each distinct server whose tokens were revoked, so
 * every caller — auth.ts ban hook, brute-force lockout, roles-shared,
 * invites, admin/users, routes/auth — notifies open SFTP tabs, not just the
 * panel-side sftp.ts routes. No tokens revoked → no emission.
 */
import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { setWsGateway } from '../websocket/gateway.js';
import {
  generateSftpToken,
  generatePermanentSftpToken,
  revokeSftpTokensForUser,
  revokeAllSftpTokensForServer,
} from '../services/sftp-token-manager.js';

const routed: Array<{ serverId: string; message: Record<string, unknown> }> = [];

const testName = `sftp-revoke-sse-${nanoid(8)}`;
let ownerId = '';
let locationId = '';
let nodeId = '';
let templateId = '';
const serverIds: string[] = [];

beforeAll(async () => {
  setWsGateway({
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: async () => {},
    routeToClients: async (serverId: string, message: Record<string, unknown>) => {
      routed.push({ serverId, message });
    },
  } as never);

  const owner = await prisma.user.create({
    data: {
      email: `${testName}-owner@example.com`,
      username: `sftprevown${nanoid(5)}`,
      name: 'SFTP Revoke SSE owner',
      emailVerified: true,
    },
  });
  ownerId = owner.id;

  const location = await prisma.location.create({
    data: { name: `${testName}-location` },
  });
  locationId = location.id;

  const node = await prisma.node.create({
    data: {
      name: `${testName}-node`,
      locationId,
      hostname: 'sftp-revoke-sse.example.com',
      publicAddress: '10.99.0.13',
      secret: `sftp-revoke-sse-${nanoid(16)}`,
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

  for (let i = 0; i < 3; i++) {
    const server = await prisma.server.create({
      data: {
        name: `${testName}-server-${i}`,
        uuid: `uuid-${nanoid(12)}`,
        templateId,
        nodeId,
        locationId,
        ownerId,
        allocatedMemoryMb: 1024,
        allocatedCpuCores: 1,
        allocatedDiskMb: 10240,
        primaryPort: 25600 + i,
        networkMode: 'bridge',
        environment: {},
      },
    });
    serverIds.push(server.id);
  }
});

beforeEach(() => {
  routed.length = 0;
});

afterAll(async () => {
  setWsGateway(null as never);
  for (const sid of serverIds) {
    await revokeAllSftpTokensForServer(sid).catch(() => {});
    await prisma.sftpPermanentToken.deleteMany({ where: { serverId: sid } }).catch(() => {});
    await prisma.server.delete({ where: { id: sid } }).catch(() => {});
  }
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {});
});

function sftpChangedFor(serverId: string) {
  return routed.filter(
    (r) => r.serverId === serverId && r.message.type === 'sftp_tokens_changed',
  );
}

describe('revokeSftpTokensForUser SSE emissions', () => {
  it('emits sftp_tokens_changed once per distinct server when revoking across all servers', async () => {
    // Tokens on two of the three servers.
    generateSftpToken(ownerId, serverIds[0]);
    generateSftpToken(ownerId, serverIds[1]);

    const count = await revokeSftpTokensForUser(ownerId);
    expect(count).toBe(2);

    expect(sftpChangedFor(serverIds[0])).toHaveLength(1);
    expect(sftpChangedFor(serverIds[1])).toHaveLength(1);
    expect(sftpChangedFor(serverIds[2])).toHaveLength(0);

    for (const call of routed) {
      expect(call.message).toMatchObject({
        type: 'sftp_tokens_changed',
        serverId: call.serverId,
      });
      expect(typeof call.message.timestamp).toBe('number');
    }
  });

  it('emits only for the specified server when serverId is provided', async () => {
    generateSftpToken(ownerId, serverIds[0]);
    generateSftpToken(ownerId, serverIds[1]);

    const count = await revokeSftpTokensForUser(ownerId, serverIds[0]);
    expect(count).toBe(1);

    expect(sftpChangedFor(serverIds[0])).toHaveLength(1);
    expect(sftpChangedFor(serverIds[1])).toHaveLength(0);

    // Clean up the remaining token on serverIds[1].
    await revokeSftpTokensForUser(ownerId, serverIds[1]);
  });

  it('emits for servers whose permanent tokens were revoked', async () => {
    await generatePermanentSftpToken(ownerId, serverIds[2]);

    const count = await revokeSftpTokensForUser(ownerId);
    expect(count).toBeGreaterThanOrEqual(1);

    expect(sftpChangedFor(serverIds[2])).toHaveLength(1);
  });

  it('emits nothing when the user has no tokens', async () => {
    const count = await revokeSftpTokensForUser(ownerId);
    expect(count).toBe(0);
    expect(routed.filter((r) => r.message.type === 'sftp_tokens_changed')).toHaveLength(0);
  });

  it('emits nothing for a user with no tokens even when other users have some', async () => {
    const other = await prisma.user.create({
      data: {
        email: `${testName}-other-${nanoid(6)}@example.com`,
        username: `sftprevoth${nanoid(5)}`,
        name: 'SFTP Revoke SSE other',
        emailVerified: true,
      },
    });
    try {
      generateSftpToken(other.id, serverIds[0]);
      const count = await revokeSftpTokensForUser(ownerId);
      expect(count).toBe(0);
      expect(routed.filter((r) => r.message.type === 'sftp_tokens_changed')).toHaveLength(0);
    } finally {
      await revokeAllSftpTokensForServer(serverIds[0]).catch(() => {});
      await prisma.user.delete({ where: { id: other.id } }).catch(() => {});
    }
  });
});
