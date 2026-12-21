import 'dotenv/config';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { Prisma } from '../generated/prisma/client.js';
import { canPanel, canServer } from '../lib/rbac/check.js';
import {
  flushRbacResolver,
  invalidateRbacResolver,
  resolvePrincipal,
  resolveUserCompiled,
} from '../lib/rbac/resolver.js';
import type { GrantScope } from '../lib/rbac/types.js';

const ids = {
  users: new Set<string>(),
  roles: new Set<string>(),
  grants: new Set<string>(),
  roleServerGrants: new Set<string>(),
  roleNodeGrants: new Set<string>(),
  assignments: new Set<string>(),
  accesses: new Set<string>(),
  keys: new Set<string>(),
  servers: new Set<string>(),
  templates: new Set<string>(),
  nodes: new Set<string>(),
  locations: new Set<string>(),
};

const originalSettings = new Map<string, number | null>();
const existingSettings = new Set<string>();

async function cleanupIds(
  values: Set<string>,
  remove: (ids: string[]) => Promise<unknown>,
): Promise<void> {
  if (values.size === 0) return;
  await remove([...values]).catch(() => {});
  values.clear();
}

beforeEach(() => {
  flushRbacResolver();
});

afterEach(async () => {
  flushRbacResolver();
  await cleanupIds(ids.accesses, (values) => prisma.serverAccess.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.keys, (values) => prisma.apikey.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.assignments, (values) => prisma.nodeAssignment.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.grants, (values) => prisma.roleGrant.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.roleServerGrants, (values) => prisma.roleServerGrant.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.roleNodeGrants, (values) => prisma.roleNodeGrant.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.servers, (values) => prisma.server.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.templates, (values) => prisma.serverTemplate.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.nodes, (values) => prisma.node.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.users, (values) => prisma.user.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.roles, (values) => prisma.role.deleteMany({ where: { id: { in: values } } }));
  await cleanupIds(ids.locations, (values) => prisma.location.deleteMany({ where: { id: { in: values } } }));
  for (const [id, version] of originalSettings) {
    if (existingSettings.has(id)) {
      await prisma.systemSetting.update({ where: { id }, data: { rbacGrantsVersion: version } }).catch(() => {});
    } else {
      await prisma.systemSetting.deleteMany({ where: { id } }).catch(() => {});
    }
  }
  originalSettings.clear();
  existingSettings.clear();
});

async function setGrantsVersion(id: string, version: number): Promise<void> {
  if (!originalSettings.has(id)) {
    const existing = await prisma.systemSetting.findUnique({
      where: { id },
      select: { rbacGrantsVersion: true },
    });
    originalSettings.set(id, existing?.rbacGrantsVersion ?? null);
    if (existing !== null) existingSettings.add(id);
  }
  await prisma.systemSetting.upsert({
    where: { id },
    create: { id, rbacGrantsVersion: version },
    update: { rbacGrantsVersion: version },
  });
}

async function createUser(label: string, options: { banned?: boolean; lockedUntil?: Date | null } = {}) {
  const suffix = nanoid(8);
  const user = await prisma.user.create({
    data: {
      email: `${label}-${suffix}@example.com`,
      username: `${label}-${suffix}`,
      name: label,
      banned: options.banned ?? false,
      lockedUntil: options.lockedUntil ?? null,
    },
  });
  ids.users.add(user.id);
  return user;
}

async function createRole(label: string, permissions: string[] = [], personalForUserId?: string) {
  const role = await prisma.role.create({
    data: {
      name: `${label}-${nanoid(8)}`,
      permissions,
      personalForUserId: personalForUserId ?? null,
    },
  });
  ids.roles.add(role.id);
  return role;
}

async function assignRole(userId: string, roleId: string): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: { roles: { connect: { id: roleId } } } });
}

async function createGrant(
  roleId: string,
  scope: GrantScope,
  permissions: string[],
  target: { nodeId?: string | null; serverId?: string | null; expiresAt?: Date | null } = {},
) {
  const grant = await prisma.roleGrant.create({
    data: {
      roleId,
      scope,
      permissions,
      nodeId: target.nodeId ?? null,
      serverId: target.serverId ?? null,
      expiresAt: target.expiresAt ?? null,
    },
  });
  ids.grants.add(grant.id);
  return grant;
}

async function createServerFixture(label: string) {
  const owner = await createUser(`${label}-owner`);
  const location = await prisma.location.create({ data: { name: `${label}-location-${nanoid(8)}` } });
  ids.locations.add(location.id);
  const node = await prisma.node.create({
    data: {
      name: `${label}-node-${nanoid(8)}`,
      locationId: location.id,
      hostname: `${label}.example.com`,
      publicAddress: '10.0.0.25',
      secret: `secret-${nanoid(16)}`,
      maxMemoryMb: 4096,
      maxCpuCores: 2,
    },
  });
  ids.nodes.add(node.id);
  const template = await prisma.serverTemplate.create({
    data: {
      name: `${label}-template-${nanoid(8)}`,
      author: 'RBAC resolver test',
      version: '1.0.0',
      image: 'alpine:latest',
      startup: 'echo test',
      stopCommand: 'stop',
      variables: [],
      supportedPorts: [],
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
    },
  });
  ids.templates.add(template.id);
  const server = await prisma.server.create({
    data: {
      uuid: `${label}-${nanoid(12)}`,
      name: `${label}-server-${nanoid(8)}`,
      templateId: template.id,
      nodeId: node.id,
      locationId: location.id,
      ownerId: owner.id,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 25575,
    },
  });
  ids.servers.add(server.id);
  return { owner, server, node };
}

async function createKey(
  userId: string,
  options: {
    grants?: unknown;
    permissions?: string[];
    allPermissions?: boolean;
    expiresAt?: Date | null;
  } = {},
) {
  const key = await prisma.apikey.create({
    data: {
      key: `rbac-test-${nanoid(16)}`,
      userId,
      permissions: options.permissions ?? [],
      allPermissions: options.allPermissions ?? false,
      expiresAt: options.expiresAt ?? null,
      grants: options.grants === undefined || options.grants === null
        ? Prisma.DbNull
        : options.grants as Prisma.InputJsonValue,
    },
  });
  ids.keys.add(key.id);
  return key;
}

describe('DB-backed RBAC resolver', () => {
  it('unions legacy rows with new grants before cutover and reads only new grants afterward', async () => {
    const now = new Date();
    const user = await createUser('cutover-user');
    const role = await createRole('cutover-role', ['user.read']);
    await assignRole(user.id, role.id);
    await createGrant(role.id, 'panel', ['role.read']);

    const legacy = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'legacy' });
    expect(legacy.panel).toEqual(new Set(['user.read', 'role.read']));

    const grants = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'grants' });
    expect(grants.panel).toEqual(new Set(['role.read']));

    await setGrantsVersion('setup', 0);
    const autoLegacy = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'auto' });
    expect(autoLegacy.panel.has('user.read')).toBe(true);

    await setGrantsVersion('setup', 1);
    const autoGrants = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'auto' });
    expect(autoGrants.panel).toEqual(new Set(['role.read']));
  });

  it('loads legacy server/node grants and assignments alongside new RoleGrant rows', async () => {
    const now = new Date();
    const fixture = await createServerFixture('legacy-pairing');
    const user = await createUser('legacy-pairing-user');
    const role = await createRole('legacy-pairing-role', ['node.read']);
    await assignRole(user.id, role.id);
    const serverGrant = await prisma.roleServerGrant.create({
      data: { roleId: role.id, serverId: fixture.server.id, permissions: ['server.start'] },
    });
    ids.roleServerGrants.add(serverGrant.id);
    const nodeGrant = await prisma.roleNodeGrant.create({
      data: { roleId: role.id, nodeId: fixture.node.id, permissions: ['file.read'] },
    });
    ids.roleNodeGrants.add(nodeGrant.id);
    const assignment = await prisma.nodeAssignment.create({
      data: { nodeId: fixture.node.id, userId: user.id },
    });
    ids.assignments.add(assignment.id);
    await createGrant(role.id, 'panel', ['role.read']);

    const compiled = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'legacy' });
    expect(compiled.panel.has('role.read')).toBe(true);
    expect(compiled.node.get(fixture.node.id)).toEqual(new Set(['node.read', 'node.view_stats']));
    expect(compiled.server.get(fixture.server.id)).toEqual(new Set(['server.start']));
    expect(compiled.serversOnNode.get(fixture.node.id)).toEqual(new Set(['file.read']));
  });

  it('includes a personal role as Direct access in both modes', async () => {
    const now = new Date();
    const user = await createUser('personal-user');
    const personal = await createRole('personal-role', ['user.read'], user.id);
    await createGrant(personal.id, 'panel', ['role.read']);

    const legacy = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'legacy' });
    expect(legacy.panel).toEqual(new Set(['user.read', 'role.read']));

    const grants = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'grants' });
    expect(grants.panel).toEqual(new Set(['role.read']));
    expect(grants.activeGrants.find((grant) => grant.permissions.includes('role.read'))?.source.kind).toBe('direct');
  });

  it('keeps shares explicit after cutover without legacy additive expansion', async () => {
    const now = new Date();
    const fixture = await createServerFixture('share');
    const user = await createUser('share-user');
    const access = await prisma.serverAccess.create({
      data: { userId: user.id, serverId: fixture.server.id, permissions: ['server.stop'] },
    });
    ids.accesses.add(access.id);

    const legacy = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'legacy' });
    expect(legacy.server.get(fixture.server.id)).toEqual(new Set(['server.stop', 'server.kill']));

    const grants = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'grants' });
    expect(grants.server.get(fixture.server.id)).toEqual(new Set(['server.stop']));
  });

  it('enforces user AND exact API-key grants on the same panel and server targets', async () => {
    const now = new Date();
    const fixture = await createServerFixture('key-ceiling');
    const user = await createUser('key-ceiling-user');
    const role = await createRole('key-ceiling-role');
    await assignRole(user.id, role.id);
    await createGrant(role.id, 'panel', ['user.read', 'role.read']);
    await createGrant(role.id, 'server', ['file.read', 'server.start'], { serverId: fixture.server.id });
    const key = await createKey(user.id, {
      grants: [
        { scope: 'panel', permissions: ['user.read', 'settings.read'] },
        { scope: 'server', serverId: fixture.server.id, permissions: ['file.read'] },
      ],
    });

    const principal = await resolvePrincipal({
      userId: user.id,
      apiKeyId: key.id,
      now,
      legacyMode: 'grants',
    });
    const target = { id: fixture.server.id, nodeId: fixture.node.id, ownerId: fixture.owner.id };
    expect(canPanel(principal, 'user.read')).toBe(true);
    expect(canPanel(principal, 'role.read')).toBe(false);
    expect(canPanel(principal, 'settings.read')).toBe(false);
    expect(canServer(principal, 'file.read', target)).toBe(true);
    expect(canServer(principal, 'server.start', target)).toBe(false);
  });

  it('adapts a NULL key grants column from the legacy flat ceiling', async () => {
    const now = new Date();
    const user = await createUser('legacy-key-user');
    const role = await createRole('legacy-key-role', ['user.read', 'role.read']);
    await assignRole(user.id, role.id);
    const key = await createKey(user.id, { permissions: ['user.read'], grants: null });

    const principal = await resolvePrincipal({
      userId: user.id,
      apiKeyId: key.id,
      now,
      legacyMode: 'legacy',
    });
    expect(canPanel(principal, 'user.read')).toBe(true);
    expect(canPanel(principal, 'role.read')).toBe(false);
  });

  it('reloads at grant expiry instead of serving a stale cached grant', async () => {
    const now = new Date();
    const expiry = new Date(now.getTime() + 60_000);
    const user = await createUser('expiry-user');
    const role = await createRole('expiry-role');
    await assignRole(user.id, role.id);
    await createGrant(role.id, 'panel', ['user.read'], { expiresAt: expiry });

    const before = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'grants' });
    expect(before.panel.has('user.read')).toBe(true);
    const atExpiry = await resolveUserCompiled({ userId: user.id, now: expiry, legacyMode: 'grants' });
    expect(atExpiry.panel.has('user.read')).toBe(false);
  });

  it('closes an allPermissions key at its row expiry', async () => {
    const now = new Date();
    const expiry = new Date(now.getTime() + 60_000);
    const user = await createUser('key-expiry-user');
    const role = await createRole('key-expiry-role');
    await assignRole(user.id, role.id);
    await createGrant(role.id, 'panel', ['user.read']);
    const key = await createKey(user.id, { allPermissions: true, expiresAt: expiry, grants: null });

    const before = await resolvePrincipal({ userId: user.id, apiKeyId: key.id, now, legacyMode: 'grants' });
    expect(canPanel(before, 'user.read')).toBe(true);
    const atExpiry = await resolvePrincipal({ userId: user.id, apiKeyId: key.id, now: expiry, legacyMode: 'grants' });
    expect(atExpiry.key?.allPermissions).toBe(false);
    expect(canPanel(atExpiry, 'user.read')).toBe(false);
  });

  it('invalidates cached snapshots for a user', async () => {
    const now = new Date();
    const user = await createUser('invalidation-user');
    const role = await createRole('invalidation-role');
    await assignRole(user.id, role.id);
    const grant = await createGrant(role.id, 'panel', ['user.read']);

    const before = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'grants' });
    expect(before.panel.has('user.read')).toBe(true);
    await prisma.roleGrant.update({ where: { id: grant.id }, data: { permissions: ['role.read'] } });
    const cached = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'grants' });
    expect(cached.panel.has('user.read')).toBe(true);

    invalidateRbacResolver(user.id);
    const after = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'grants' });
    expect(after.panel).toEqual(new Set(['role.read']));
  });

  it('ignores ban/lock only for explicit guard compilation and never caches that view', async () => {
    const now = new Date();
    const user = await createUser('banned-protected-user', {
      banned: true,
      lockedUntil: new Date(now.getTime() + 60_000),
    });
    const role = await createRole('banned-protected-role');
    await assignRole(user.id, role.id);
    await createGrant(role.id, 'panel', ['role.update']);

    const runtime = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'grants' });
    expect(runtime.panel.size).toBe(0);
    expect(runtime.activeGrants).toEqual([]);

    const guard = await resolveUserCompiled({
      userId: user.id,
      now,
      legacyMode: 'grants',
      ignoreAccountStatus: true,
    });
    expect(guard.panel.has('role.update')).toBe(true);
    expect(guard.activeGrants).toHaveLength(1);

    const runtimeAgain = await resolveUserCompiled({ userId: user.id, now, legacyMode: 'grants' });
    expect(runtimeAgain.panel.size).toBe(0);

    const guardPrincipal = await resolvePrincipal({
      userId: user.id,
      now,
      legacyMode: 'grants',
      ignoreAccountStatus: true,
    });
    expect(guardPrincipal.user.panel.has('role.update')).toBe(true);
    const runtimePrincipal = await resolvePrincipal({ userId: user.id, now, legacyMode: 'grants' });
    expect(runtimePrincipal.user.panel.size).toBe(0);
  });
});
