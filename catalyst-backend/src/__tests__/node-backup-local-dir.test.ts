/**
 * DB-backed tests for Node POST/PUT handling of `backupLocalDir`:
 * normalization (trailing slash stripped), validation errors with reasons,
 * null/"" clearing, round-trip through PUT, and the serverDataDir-change
 * containment re-check (both the node's own value and per-server overrides).
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import type { WebSocketGateway } from '../websocket/gateway.js';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { nodeRoutes } from '../routes/nodes.js';

let roleId = '';
let userId = '';
let locationId = '';
let templateId = '';
// Track every unique node name we attempt to create so cleanup can find rows
// even when the POST returned a non-200 status after the row was written.
const createdNodeNames: string[] = [];

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request) => {
    request.user = {
      userId,
      email: 'nbld@t.com',
      username: 'nbld',
      permissions: ['*'],
    };
  });
  app.decorate('wsGateway', {
    pushToAdminSubscribers: () => {},
    pushToGlobalSubscribers: () => {},
    sendToAgent: async () => true,
    closeAgentConnections: () => {},
    failPendingRequestsForNodePublic: () => {},
  } as unknown as WebSocketGateway);
  app.register(nodeRoutes, { prefix: '/api/nodes' });
  return app;
}

beforeAll(async () => {
  const role = await prisma.role.create({
    data: { name: `test-nbld-role-${nanoid(8)}`, permissions: ['*'] },
  });
  roleId = role.id;
  const user = await prisma.user.create({
    data: {
      email: `nbld-${nanoid(6)}@t.com`,
      username: `nbld_${nanoid(4)}`,
      name: 'nbld',
      emailVerified: true,
      roles: { connect: { id: roleId } },
    },
  });
  userId = user.id;
  const loc = await prisma.location.create({ data: { name: `test-nbld-loc-${nanoid(8)}` } });
  locationId = loc.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `test-nbld-tpl-${nanoid(8)}`,
      author: 'T',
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
  templateId = template.id;
});

afterAll(async () => {
  // Look up created nodes by their unique names — covers rows written even
  // when the POST response was not 200.
  const nodes = await prisma.node.findMany({
    where: { name: { in: createdNodeNames } },
    select: { id: true },
  }).catch(() => []);
  for (const node of nodes) {
    await prisma.server.deleteMany({ where: { nodeId: node.id } }).catch(() => {});
    await prisma.node.delete({ where: { id: node.id } }).catch(() => {});
  }
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  if (roleId) await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
});

async function createNode(overrides: Record<string, unknown> = {}) {
  const name = `nbld-node-${nanoid(8)}`;
  createdNodeNames.push(name);
  const app = buildApp();
  const res = await app.inject({
    method: 'POST',
    url: '/api/nodes',
    payload: {
      name,
      locationId,
      hostname: 'nbld.example.com',
      publicAddress: '10.0.0.30',
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      ...overrides,
    },
  });
  await app.close();
  return res;
}

async function putNode(id: string, payload: Record<string, unknown>) {
  const app = buildApp();
  const res = await app.inject({
    method: 'PUT',
    url: `/api/nodes/${id}`,
    payload,
  });
  await app.close();
  return res;
}

describe('POST /api/nodes — backupLocalDir', () => {
  it('stores a valid value normalized (trailing slash stripped)', async () => {
    const res = await createNode({ backupLocalDir: '/mnt/backup/catalyst/' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { id: string } };
    const id = body.data.id;

    const row = await prisma.node.findUnique({ where: { id }, select: { backupLocalDir: true } });
    expect(row?.backupLocalDir).toBe('/mnt/backup/catalyst');
  });

  it('rejects an invalid value with 400 BACKUP_LOCAL_DIR_INVALID and params.reason', async () => {
    const res = await createNode({ backupLocalDir: '/etc/backups' });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; params?: { reason?: string } };
    expect(body.code).toBe('BACKUP_LOCAL_DIR_INVALID');
    expect(body.params?.reason).toBe('system_directory');
  });

  it('rejects a relative path with reason not_absolute', async () => {
    const res = await createNode({ backupLocalDir: 'relative/path' });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; params?: { reason?: string } };
    expect(body.code).toBe('BACKUP_LOCAL_DIR_INVALID');
    expect(body.params?.reason).toBe('not_absolute');
  });

  it('rejects a path inside serverDataDir (outside the backups subtree)', async () => {
    const res = await createNode({
      serverDataDir: '/srv/catalyst',
      backupLocalDir: '/srv/catalyst/my-server',
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; params?: { reason?: string } };
    expect(body.code).toBe('BACKUP_LOCAL_DIR_INVALID');
    expect(body.params?.reason).toBe('inside_server_data');
  });

  it('accepts a path inside the serverDataDir/backups subtree', async () => {
    const res = await createNode({
      serverDataDir: '/srv/catalyst',
      backupLocalDir: '/srv/catalyst/backups',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { id: string } };
    const id = body.data.id;
    const row = await prisma.node.findUnique({
      where: { id },
      select: { backupLocalDir: true },
    });
    expect(row?.backupLocalDir).toBe('/srv/catalyst/backups');
  });
});

describe('PUT /api/nodes/:nodeId — backupLocalDir', () => {
  it('stores a valid value normalized and round-trips through PUT', async () => {
    const createRes = await createNode();
    expect(createRes.statusCode).toBe(200);
    const createBody = createRes.json() as { data: { id: string } };
    const id = createBody.data.id;

    // PUT a value with a trailing slash — stored normalized.
    const putRes = await putNode(id, { backupLocalDir: '/mnt/backup/roundtrip/' });
    expect(putRes.statusCode).toBe(200);

    const row = await prisma.node.findUnique({ where: { id }, select: { backupLocalDir: true } });
    expect(row?.backupLocalDir).toBe('/mnt/backup/roundtrip');

    // PUT the same normalized value again — round-trips unchanged.
    const putRes2 = await putNode(id, { backupLocalDir: '/mnt/backup/roundtrip' });
    expect(putRes2.statusCode).toBe(200);
    const row2 = await prisma.node.findUnique({ where: { id }, select: { backupLocalDir: true } });
    expect(row2?.backupLocalDir).toBe('/mnt/backup/roundtrip');
  });

  it('clears the value on null', async () => {
    const createRes = await createNode({ backupLocalDir: '/mnt/backup/to-clear' });
    expect(createRes.statusCode).toBe(200);
    const createBody = createRes.json() as { data: { id: string } };
    const id = createBody.data.id;

    const res = await putNode(id, { backupLocalDir: null });
    expect(res.statusCode).toBe(200);

    const row = await prisma.node.findUnique({ where: { id }, select: { backupLocalDir: true } });
    expect(row?.backupLocalDir).toBeNull();
  });

  it('clears the value on empty string', async () => {
    const createRes = await createNode({ backupLocalDir: '/mnt/backup/to-clear-2' });
    expect(createRes.statusCode).toBe(200);
    const createBody = createRes.json() as { data: { id: string } };
    const id = createBody.data.id;

    const res = await putNode(id, { backupLocalDir: '' });
    expect(res.statusCode).toBe(200);

    const row = await prisma.node.findUnique({ where: { id }, select: { backupLocalDir: true } });
    expect(row?.backupLocalDir).toBeNull();
  });

  it('leaves the stored value unchanged when backupLocalDir is absent', async () => {
    const createRes = await createNode({ backupLocalDir: '/mnt/backup/untouched' });
    expect(createRes.statusCode).toBe(200);
    const createBody = createRes.json() as { data: { id: string } };
    const id = createBody.data.id;

    const res = await putNode(id, { description: 'just updating something else' });
    expect(res.statusCode).toBe(200);

    const row = await prisma.node.findUnique({ where: { id }, select: { backupLocalDir: true } });
    expect(row?.backupLocalDir).toBe('/mnt/backup/untouched');
  });

  it('rejects an invalid value with 400 and reason', async () => {
    const createRes = await createNode();
    expect(createRes.statusCode).toBe(200);
    const createBody = createRes.json() as { data: { id: string } };
    const id = createBody.data.id;

    const res = await putNode(id, { backupLocalDir: '/' });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; params?: { reason?: string } };
    expect(body.code).toBe('BACKUP_LOCAL_DIR_INVALID');
    expect(body.params?.reason).toBe('root');
  });

  it('rejects a serverDataDir change when the node backupLocalDir falls inside the new data dir (non-backups subtree)', async () => {
    const createRes = await createNode({
      serverDataDir: '/var/lib/catalyst/servers',
      backupLocalDir: '/mnt/data/server-files',
    });
    expect(createRes.statusCode).toBe(200);
    const createBody = createRes.json() as { data: { id: string } };
    const id = createBody.data.id;

    // Move serverDataDir to /mnt/data — now /mnt/data/server-files is inside
    // the data dir but NOT under /mnt/data/backups → rejected.
    const res = await putNode(id, { serverDataDir: '/mnt/data' });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; params?: { reason?: string } };
    expect(body.code).toBe('BACKUP_LOCAL_DIR_INVALID');
    expect(body.params?.reason).toBe('inside_server_data');

    // The node row is unchanged.
    const row = await prisma.node.findUnique({
      where: { id },
      select: { serverDataDir: true, backupLocalDir: true },
    });
    expect(row?.serverDataDir).toBe('/var/lib/catalyst/servers');
    expect(row?.backupLocalDir).toBe('/mnt/data/server-files');
  });

  it('allows a serverDataDir change when the node backupLocalDir stays under the new backups subtree', async () => {
    const createRes = await createNode({
      serverDataDir: '/var/lib/catalyst/servers',
      backupLocalDir: '/mnt/data/backups',
    });
    expect(createRes.statusCode).toBe(200);
    const createBody = createRes.json() as { data: { id: string } };
    const id = createBody.data.id;

    // Move serverDataDir to /mnt/data — /mnt/data/backups is under
    // /mnt/data/backups (the backups subtree) → allowed.
    const res = await putNode(id, { serverDataDir: '/mnt/data' });
    expect(res.statusCode).toBe(200);

    const row = await prisma.node.findUnique({
      where: { id },
      select: { serverDataDir: true, backupLocalDir: true },
    });
    expect(row?.serverDataDir).toBe('/mnt/data');
    expect(row?.backupLocalDir).toBe('/mnt/data/backups');
  });

  it('rejects a serverDataDir change when a per-server override falls inside the new data dir, node row unchanged', async () => {
    const createRes = await createNode({
      serverDataDir: '/var/lib/catalyst/servers',
    });
    expect(createRes.statusCode).toBe(200);
    const createBody = createRes.json() as { data: { id: string } };
    const id = createBody.data.id;

    // Create a server on this node with a backupLocalDir override.
    const server = await prisma.server.create({
      data: {
        uuid: `nbld-${nanoid(12)}`,
        name: `nbld-srv-${nanoid(8)}`,
        templateId,
        nodeId: id,
        locationId,
        ownerId: userId,
        allocatedMemoryMb: 512,
        allocatedCpuCores: 1,
        primaryPort: 25600,
        status: 'stopped',
        backupLocalDir: '/mnt/data/server-override',
      },
    });

    try {
      // Move serverDataDir to /mnt/data — the server override
      // /mnt/data/server-override falls inside the new data dir (not under
      // /mnt/data/backups) → rejected.
      const res = await putNode(id, { serverDataDir: '/mnt/data' });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { code?: string; params?: { reason?: string } };
      expect(body.code).toBe('BACKUP_LOCAL_DIR_INVALID');
      expect(body.params?.reason).toBe('inside_server_data');

      // Re-read the node: the rejected PUT must not have mutated the row.
      const row = await prisma.node.findUnique({
        where: { id },
        select: { serverDataDir: true, backupLocalDir: true },
      });
      expect(row?.serverDataDir).toBe('/var/lib/catalyst/servers');
      expect(row?.backupLocalDir).toBeNull();
    } finally {
      await prisma.server.delete({ where: { id: server.id } }).catch(() => {});
    }
  });

  it('allows a serverDataDir change when a per-server override stays under the new backups subtree', async () => {
    const createRes = await createNode({
      serverDataDir: '/var/lib/catalyst/servers',
    });
    expect(createRes.statusCode).toBe(200);
    const createBody = createRes.json() as { data: { id: string } };
    const id = createBody.data.id;

    // Server override under /mnt/data/backups/ — inside the backups subtree
    // of the NEW data dir, so the move must be allowed.
    const server = await prisma.server.create({
      data: {
        uuid: `nbld-${nanoid(12)}`,
        name: `nbld-srv-${nanoid(8)}`,
        templateId,
        nodeId: id,
        locationId,
        ownerId: userId,
        allocatedMemoryMb: 512,
        allocatedCpuCores: 1,
        primaryPort: 25601,
        status: 'stopped',
        backupLocalDir: '/mnt/data/backups/server-override',
      },
    });

    try {
      const res = await putNode(id, { serverDataDir: '/mnt/data' });
      expect(res.statusCode).toBe(200);

      const row = await prisma.node.findUnique({
        where: { id },
        select: { serverDataDir: true, backupLocalDir: true },
      });
      expect(row?.serverDataDir).toBe('/mnt/data');
    } finally {
      await prisma.server.delete({ where: { id: server.id } }).catch(() => {});
    }
  });
});
