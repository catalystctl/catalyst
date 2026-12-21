/**
 * Route-level integration tests for src/routes/rbac.ts (the RBAC grant APIs),
 * mounted at /api/rbac like src/server.ts does.
 *
 * Binding contract: docs/superpowers/specs/2026-12-18-permissions-redesign-design.md
 * (working consolidation: permissions-implementation-contract.md). Covers:
 * - catalog authentication
 * - role read/create/update permission denial
 * - grants-mode enforcement (SystemSetting.rbacGrantsVersion marker)
 * - Direct access self-read versus other-user guards
 * - role assignment guards (incl. coverage and last-holder invariant)
 * - effective-access self/other-user visibility
 * - migration endpoints (superuser guard ordering, checksum validation,
 *   read-only status/plan/review, audited rollback no-op)
 *
 * Runs against the real per-worker dev PostgreSQL via Fastify inject + prisma.
 * Every fixture row is removed in afterAll, and the SystemSetting marker this
 * file toggles is restored to its prior state so other test files sharing the
 * worker database are unaffected.
 *
 * Fixture roles carry BOTH the legacy Role.permissions array and matching
 * RoleGrant rows so the same actors resolve identical authority in legacy mode
 * (marker absent) and grants mode (marker >= 1); the resolver reads only one
 * of the two stores per mode.
 */
import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import type { Prisma } from '../generated/prisma/client.js';
import { rbacRoutes } from '../routes/rbac.js';
import { flushRbacResolver } from '../lib/rbac/resolver.js';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** Well-formed but non-existent id: referenced rows fail AFTER the gate. */
const NON_EXISTENT_ID = 'cnonexistent00000000contract';

// ---------------------------------------------------------------------------
// Response body shapes (only the fields these tests assert on).
// ---------------------------------------------------------------------------
interface ProblemBody {
  success?: boolean;
  code?: string;
  detail?: string;
  title?: string;
  error?: string;
}

interface GrantSourceRow {
  kind: string;
  roleId?: string;
  roleName?: string;
}

interface PermissionRow {
  permission: string;
  allowed: boolean;
  sources: GrantSourceRow[];
}

interface NodeAccessRow {
  nodeId: string;
  nodeName: string;
  permissions: PermissionRow[];
}

interface ServerAccessRow {
  serverId: string;
  serverName: string;
  nodeId: string;
  permissions: PermissionRow[];
}

interface DirectGrantRow {
  scope: string;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
}

interface CatalogBody {
  success: boolean;
  data: {
    panelPermissions: string[];
    nodePermissions: string[];
    serverPermissions: string[];
    panelGroups: unknown[];
    panelToggles: unknown[];
    nodeLevels: unknown[];
    serverLevels: unknown[];
  };
}

interface RoleListBody {
  success: boolean;
  data: Array<{ id: string; name: string }>;
}

interface RoleDetailBody {
  success: boolean;
  data: { id: string; name: string; administratorLevel: boolean };
}

interface DirectAccessBody {
  success: boolean;
  data: { userId: string; grants: DirectGrantRow[]; migratedFrom: string[] };
}

interface DirectWriteBody {
  success: boolean;
  data: { userId: string; grants: DirectGrantRow[] };
}

interface EffectiveAccessBody {
  success: boolean;
  data: {
    userId: string;
    superuser: boolean;
    panel: PermissionRow[];
    nodes: NodeAccessRow[];
    servers: ServerAccessRow[];
    directAccess: DirectGrantRow[];
    migratedFrom: string[];
    inventoryLimited: boolean;
  };
}

interface MigrationStatusBody {
  success: boolean;
  data: {
    active: boolean;
    version: number;
    baselineChecksum: string | null;
    currentChecksum: string;
    canRollback: boolean;
    notes: number;
    quarantines: number;
  };
}

interface MigrationPlanBody {
  success: boolean;
  data: { checksum: string };
}

interface MigrationReviewBody {
  success: boolean;
  data: { notes: unknown[]; quarantines: unknown[] };
}

interface ApiResult<T> {
  status: number;
  body: T;
  contentType: string;
}

/** Build a minimal app that mounts only the RBAC routes behind a stub auth hook. */
async function api<T = ProblemBody>(
  asUserId: string | null,
  method: Method,
  url: string,
  payload?: Record<string, unknown>,
  apiKeyId?: string,
): Promise<ApiResult<T>> {
  const app = Fastify({ logger: false });
  // Mirrors the production authenticate contract: 401 { error: 'Unauthorized' }
  // when there is no session, otherwise request.user carries the user id and
  // optional API-key id used by the live principal resolver.
  app.decorate('authenticate', async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (asUserId === null) {
      await reply.status(401).send({ error: 'Unauthorized' });
      return;
    }
    request.user = {
      userId: asUserId,
      email: 'rbac-routes@example.com',
      username: 'rbac-routes',
      ...(apiKeyId ? { apiKeyId } : {}),
    };
  });
  await app.register(rbacRoutes, { prefix: '/api/rbac' });
  try {
    const res = await app.inject({
      method,
      url,
      ...(payload !== undefined ? { payload } : {}),
    });
    let body: T;
    try {
      body = JSON.parse(res.body) as T;
    } catch {
      body = res.body as unknown as T;
    }
    return { status: res.statusCode, body, contentType: String(res.headers['content-type'] ?? '') };
  } finally {
    await app.close();
  }
}

// ---------------------------------------------------------------------------
// Grants-mode marker (SystemSetting.rbacGrantsVersion) with save/restore.
// rbacGrantsOnly() treats ANY row with rbacGrantsVersion >= 1 as the marker.
// SystemSetting ids are constrained to the known singleton rows, and the
// production migration service writes the marker to the 'security' row
// (src/services/rbac-migration.ts), so this file toggles that same row and
// restores its prior rbacGrantsVersion afterwards (row removed when it did
// not exist before), leaving other test files in the worker unaffected.
// ---------------------------------------------------------------------------
const MARKER_ID = 'security';
const markerOriginal = new Map<string, number | null>();
const markerExisted = new Set<string>();

async function setGrantsMode(enabled: boolean): Promise<void> {
  if (!markerOriginal.has(MARKER_ID)) {
    const existing = await prisma.systemSetting.findUnique({
      where: { id: MARKER_ID },
      select: { rbacGrantsVersion: true },
    });
    markerOriginal.set(MARKER_ID, existing?.rbacGrantsVersion ?? null);
    if (existing !== null) markerExisted.add(MARKER_ID);
  }
  if (enabled) {
    await prisma.systemSetting.upsert({
      where: { id: MARKER_ID },
      create: { id: MARKER_ID, rbacGrantsVersion: 1 },
      update: { rbacGrantsVersion: 1 },
    });
  } else if (markerExisted.has(MARKER_ID)) {
    // The row pre-dated this file: restore its original marker value instead
    // of deleting the row (its other settings columns must survive).
    await prisma.systemSetting.update({
      where: { id: MARKER_ID },
      data: { rbacGrantsVersion: markerOriginal.get(MARKER_ID) ?? null },
    });
  } else {
    await prisma.systemSetting.deleteMany({ where: { id: MARKER_ID } });
  }
  flushRbacResolver();
}

async function restoreMarker(): Promise<void> {
  for (const [id, version] of markerOriginal) {
    if (markerExisted.has(id)) {
      await prisma.systemSetting.update({ where: { id }, data: { rbacGrantsVersion: version } }).catch(() => {});
    } else {
      await prisma.systemSetting.deleteMany({ where: { id } }).catch(() => {});
    }
  }
  markerOriginal.clear();
  markerExisted.clear();
  flushRbacResolver();
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const suffix = nanoid(8);
const userIds: string[] = [];
const roleIds: string[] = [];
const createdRoleIds: string[] = [];

let rootId = '';
let readerId = '';
let roleManagerId = '';
let noPermsId = '';
let viewerTargetId = '';
let targetId = '';
let directTargetId = '';
let directUserId = '';
let protectedTargetId = '';

let rootRoleId = '';
let readerRoleId = '';
let managerRoleId = '';
let protectedTargetRoleId = '';
let powerfulRoleId = '';
let adminLevelRoleId = '';
let editableRoleId = '';
let personalRoleId = '';

let locationId = '';
let nodeId = '';
let templateId = '';
let server1Id = '';
let server2Id = '';

async function createUser(label: string, roleId?: string): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: `rbac-routes-${label}-${suffix}@example.com`,
      username: `rbacr${label}${suffix}`,
      name: label,
      emailVerified: true,
      ...(roleId ? { roles: { connect: { id: roleId } } } : {}),
    },
  });
  userIds.push(user.id);
  return user.id;
}

async function createRole(label: string, legacyPermissions: string[], panelGrants: string[]): Promise<string> {
  const role = await prisma.role.create({
    data: { name: `rbac-routes-${label}-${suffix}`, permissions: legacyPermissions },
  });
  roleIds.push(role.id);
  if (panelGrants.length > 0) {
    await prisma.roleGrant.create({
      data: { roleId: role.id, scope: 'panel', permissions: panelGrants },
    });
  }
  return role.id;
}

beforeAll(async () => {
  // Actors. root is the only superuser; roleManager holds role.* + user.set_roles
  // + user.read but is NOT a superuser (and is itself a protected account).
  rootRoleId = await createRole('root', ['*'], ['*']);
  readerRoleId = await createRole('reader', ['role.read'], ['role.read']);
  managerRoleId = await createRole('manager', ['role.read', 'role.create', 'role.update', 'user.set_roles', 'user.read'], ['role.read', 'role.create', 'role.update', 'user.set_roles', 'user.read']);
  protectedTargetRoleId = await createRole('protected', ['settings.write'], ['settings.write']);
  // Unassigned roles used as guard subjects.
  powerfulRoleId = await createRole('powerful', [], ['user.delete']);
  editableRoleId = await createRole('editable', [], ['role.read']);
  const adminLevelRole = await prisma.role.create({
    data: { name: `rbac-routes-adminlevel-${suffix}`, permissions: [], administratorLevel: true },
  });
  adminLevelRoleId = adminLevelRole.id;
  roleIds.push(adminLevelRoleId);

  rootId = await createUser('root', rootRoleId);
  readerId = await createUser('reader', readerRoleId);
  roleManagerId = await createUser('manager', managerRoleId);
  noPermsId = await createUser('noperms');
  viewerTargetId = await createUser('viewertarget');
  targetId = await createUser('target');
  directTargetId = await createUser('directtarget');
  directUserId = await createUser('directuser');
  protectedTargetId = await createUser('protectedtarget', protectedTargetRoleId);

  const location = await prisma.location.create({ data: { name: `rbac-routes-loc-${suffix}` } });
  locationId = location.id;
  const node = await prisma.node.create({
    data: {
      name: `rbac-routes-node-${suffix}`,
      locationId,
      hostname: 'rbac-routes.example.com',
      publicAddress: '10.99.0.55',
      secret: `secret-${nanoid(16)}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
    },
  });
  nodeId = node.id;
  const template = await prisma.serverTemplate.create({
    data: {
      name: `rbac-routes-template-${suffix}`,
      author: 'Test',
      version: '1.0.0',
      image: 'alpine:latest',
      startup: 'echo hello',
      stopCommand: 'stop',
      supportedPorts: [],
      variables: [],
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
    },
  });
  templateId = template.id;
  const server1 = await prisma.server.create({
    data: {
      uuid: `rbac-routes-s1-${nanoid(12)}`,
      name: `rbac-routes-server1-${suffix}`,
      templateId,
      nodeId,
      locationId,
      ownerId: rootId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 26101,
      status: 'stopped',
    },
  });
  server1Id = server1.id;
  const server2 = await prisma.server.create({
    data: {
      uuid: `rbac-routes-s2-${nanoid(12)}`,
      name: `rbac-routes-server2-${suffix}`,
      templateId,
      nodeId,
      locationId,
      ownerId: viewerTargetId,
      allocatedMemoryMb: 512,
      allocatedCpuCores: 1,
      primaryPort: 26102,
      status: 'stopped',
    },
  });
  server2Id = server2.id;

  // Personal Direct access role for directUser: one node grant on nodeId.
  const personalRole = await prisma.role.create({
    data: {
      name: `Direct access (${directUserId})`,
      description: 'Personal Direct access; this role cannot be assigned to anyone else.',
      permissions: [],
      personalForUserId: directUserId,
      migratedFrom: [],
      administratorLevel: false,
      grants: { create: [{ scope: 'node', nodeId, permissions: ['node.read'] }] },
    },
  });
  personalRoleId = personalRole.id;
  roleIds.push(personalRoleId);
});

afterAll(async () => {
  await restoreMarker();
  // Audit rows written by the routes (actor userId or resourceId).
  await prisma.auditLog.deleteMany({
    where: { OR: [{ userId: { in: userIds } }, { resourceId: { in: [...roleIds, ...createdRoleIds, ...userIds] } }] },
  }).catch(() => {});
  // Personal roles created through PUT direct-access during the tests.
  await prisma.role.deleteMany({ where: { personalForUserId: { in: userIds } } }).catch(() => {});
  await prisma.role.deleteMany({ where: { id: { in: [...roleIds, ...createdRoleIds] } } }).catch(() => {});
  await prisma.server.deleteMany({ where: { id: { in: [server1Id, server2Id] } } }).catch(() => {});
  if (templateId) await prisma.serverTemplate.delete({ where: { id: templateId } }).catch(() => {});
  if (nodeId) await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
  if (locationId) await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  flushRbacResolver();
});

beforeEach(() => {
  flushRbacResolver();
});

// ---------------------------------------------------------------------------
// Catalog authentication
// ---------------------------------------------------------------------------
describe('catalog authentication', () => {
  it('rejects unauthenticated requests to the catalog with 401', async () => {
    const res = await api(null, 'GET', '/api/rbac/catalog');
    expect(res.status).toBe(401);
  });

  it('rejects unauthenticated requests to the role list with 401', async () => {
    const res = await api(null, 'GET', '/api/rbac/roles');
    expect(res.status).toBe(401);
  });

  it('serves the full permission catalog to any signed-in user, no permission required', async () => {
    const res = await api<CatalogBody>(noPermsId, 'GET', '/api/rbac/catalog');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.panelPermissions).toContain('role.read');
    expect(res.body.data.panelPermissions).toContain('user.set_roles');
    expect(res.body.data.nodePermissions).toContain('node.read');
    expect(res.body.data.serverPermissions).toContain('server.read');
    expect(res.body.data.serverPermissions).toContain('server.share');
    expect(Array.isArray(res.body.data.panelGroups)).toBe(true);
    expect(Array.isArray(res.body.data.panelToggles)).toBe(true);
    expect(Array.isArray(res.body.data.nodeLevels)).toBe(true);
    expect(Array.isArray(res.body.data.serverLevels)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Grants-mode enforcement (SystemSetting.rbacGrantsVersion marker absent)
// ---------------------------------------------------------------------------
describe('grants-mode enforcement', () => {
  beforeEach(async () => {
    await setGrantsMode(false);
  });

  it('returns 409 RBAC_MIGRATION_REQUIRED on GET /roles for a user holding role.read', async () => {
    const res = await api(readerId, 'GET', '/api/rbac/roles');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('RBAC_MIGRATION_REQUIRED');
  });

  it('checks role.read before grants mode on GET /roles (403 for a user without it)', async () => {
    const res = await api(noPermsId, 'GET', '/api/rbac/roles');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });

  it('returns 409 on POST /roles for a user holding role.create', async () => {
    const res = await api(roleManagerId, 'POST', '/api/rbac/roles', { name: `rbac-routes-off-${suffix}`, grants: [] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('RBAC_MIGRATION_REQUIRED');
  });

  it('checks role.create before grants mode on POST /roles (403 without it)', async () => {
    const res = await api(readerId, 'POST', '/api/rbac/roles', { name: `rbac-routes-off-${suffix}`, grants: [] });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });

  it('checks PUT /roles/:roleId authorization before grants mode', async () => {
    const asRoot = await api(rootId, 'PUT', `/api/rbac/roles/${readerRoleId}`, { name: 'x' });
    expect(asRoot.status).toBe(409);
    expect(asRoot.body.code).toBe('RBAC_MIGRATION_REQUIRED');
    const asNoPerms = await api(noPermsId, 'PUT', `/api/rbac/roles/${readerRoleId}`, { name: 'x' });
    expect(asNoPerms.status).toBe(403);
    expect(asNoPerms.body.code).toBe('PERMISSION_DENIED');
  });

  it('returns 409 on PUT direct-access, role assignment, and unassignment', async () => {
    const direct = await api(rootId, 'PUT', `/api/rbac/users/${directTargetId}/direct-access`, { grants: [] });
    expect(direct.status).toBe(409);
    expect(direct.body.code).toBe('RBAC_MIGRATION_REQUIRED');
    const assign = await api(rootId, 'POST', `/api/rbac/users/${targetId}/roles/${readerRoleId}`);
    expect(assign.status).toBe(409);
    expect(assign.body.code).toBe('RBAC_MIGRATION_REQUIRED');
    const unassign = await api(rootId, 'DELETE', `/api/rbac/users/${targetId}/roles/${readerRoleId}`);
    expect(unassign.status).toBe(409);
    expect(unassign.body.code).toBe('RBAC_MIGRATION_REQUIRED');

    const deniedDirect = await api(noPermsId, 'PUT', `/api/rbac/users/${directTargetId}/direct-access`, { grants: [] });
    expect(deniedDirect.status).toBe(403);
    const deniedAssign = await api(noPermsId, 'POST', `/api/rbac/users/${targetId}/roles/${readerRoleId}`);
    expect(deniedAssign.status).toBe(403);
    const deniedUnassign = await api(noPermsId, 'DELETE', `/api/rbac/users/${targetId}/roles/${readerRoleId}`);
    expect(deniedUnassign.status).toBe(403);
  });

  it('answers RBAC_MIGRATION_REQUIRED before validation and coverage errors on role writes', async () => {
    // Missing name (would be a 400 validation error in grants mode).
    const invalid = await api(roleManagerId, 'POST', '/api/rbac/roles', { grants: [] });
    expect(invalid.status).toBe(409);
    expect(invalid.body.code).toBe('RBAC_MIGRATION_REQUIRED');

    // A grant the editor does not hold (would be a 403 coverage error).
    const escalate = await api(roleManagerId, 'POST', '/api/rbac/roles', {
      name: `rbac-routes-off-escalate-${suffix}`,
      grants: [{ scope: 'panel', permissions: ['user.delete'] }],
    });
    expect(escalate.status).toBe(409);
    expect(escalate.body.code).toBe('RBAC_MIGRATION_REQUIRED');

    // PUT with a retired permission (would be a 400 validation error).
    const putInvalid = await api(rootId, 'PUT', `/api/rbac/roles/${editableRoleId}`, {
      grants: [{ scope: 'panel', permissions: ['admin.read'] }],
    });
    expect(putInvalid.status).toBe(409);
    expect(putInvalid.body.code).toBe('RBAC_MIGRATION_REQUIRED');
  });

  it('leaves read-only paths (direct-access read, effective-access) usable without grants mode', async () => {
    const direct = await api<DirectAccessBody>(roleManagerId, 'GET', `/api/rbac/users/${targetId}/direct-access`);
    expect(direct.status).toBe(200);
    expect(direct.body.success).toBe(true);
    const effective = await api<EffectiveAccessBody>(noPermsId, 'GET', '/api/rbac/effective-access');
    expect(effective.status).toBe(200);
    expect(effective.body.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Role read/create/update permission denial (grants mode ON)
// ---------------------------------------------------------------------------
describe('role read/create/update permission denial', () => {
  beforeEach(async () => {
    await setGrantsMode(true);
  });

  it('denies GET /roles without role.read', async () => {
    const res = await api(noPermsId, 'GET', '/api/rbac/roles');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    expect(res.contentType).toContain('application/problem+json');
  });

  it('denies GET /roles/:roleId without role.read', async () => {
    const res = await api(noPermsId, 'GET', `/api/rbac/roles/${readerRoleId}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });

  it('lists roles for a role.read holder and excludes personal Direct access roles', async () => {
    const res = await api<RoleListBody>(readerId, 'GET', '/api/rbac/roles');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const ids = res.body.data.map((role) => role.id);
    expect(ids).toContain(readerRoleId);
    expect(ids).not.toContain(personalRoleId);
  });

  it('reads one role for a role.read holder', async () => {
    const res = await api<RoleDetailBody>(readerId, 'GET', `/api/rbac/roles/${readerRoleId}`);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(readerRoleId);
  });

  it('returns 404 for a personal role id and for an unknown role id on GET /roles/:roleId', async () => {
    const personal = await api(readerId, 'GET', `/api/rbac/roles/${personalRoleId}`);
    expect(personal.status).toBe(404);
    expect(personal.body.code).toBe('ROLE_NOT_FOUND');
    const missing = await api(readerId, 'GET', '/api/rbac/roles/no-such-role');
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('ROLE_NOT_FOUND');
  });

  it('denies POST /roles without role.create', async () => {
    const noPerms = await api(noPermsId, 'POST', '/api/rbac/roles', { name: 'x', grants: [] });
    expect(noPerms.status).toBe(403);
    expect(noPerms.body.code).toBe('PERMISSION_DENIED');
    const reader = await api(readerId, 'POST', '/api/rbac/roles', { name: 'x', grants: [] });
    expect(reader.status).toBe(403);
    expect(reader.body.code).toBe('PERMISSION_DENIED');
  });

  it('denies PUT /roles/:roleId without role.update', async () => {
    const res = await api(noPermsId, 'PUT', `/api/rbac/roles/${readerRoleId}`, { name: 'x' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    expect(res.body.detail).toContain('role.update');
  });

  it('denies editing a role assigned to your own account', async () => {
    const res = await api(readerId, 'PUT', `/api/rbac/roles/${readerRoleId}`, { name: 'x' });
    expect(res.status).toBe(403);
    expect(res.body.detail).toContain('own account');
  });

  it('denies editing a protected (administratorLevel) role to a non-superuser', async () => {
    const res = await api(roleManagerId, 'PUT', `/api/rbac/roles/${adminLevelRoleId}`, { description: 'x' });
    expect(res.status).toBe(403);
    expect(res.body.detail).toContain('superuser');
  });

  it('rejects personal roles and unknown roles on PUT /roles/:roleId with 404', async () => {
    const personal = await api(rootId, 'PUT', `/api/rbac/roles/${personalRoleId}`, { name: 'x' });
    expect(personal.status).toBe(404);
    expect(personal.body.code).toBe('ROLE_NOT_FOUND');
    const missing = await api(rootId, 'PUT', '/api/rbac/roles/no-such-role', { name: 'x' });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('ROLE_NOT_FOUND');
  });
});

// ---------------------------------------------------------------------------
// Role create/update positive paths and escalation guards (grants mode ON)
// ---------------------------------------------------------------------------
describe('role create/update guards', () => {
  beforeEach(async () => {
    await setGrantsMode(true);
  });

  it('lets a role.create holder create a role with grants they themselves hold', async () => {
    const name = `rbac-routes-created-${suffix}`;
    const res = await api<RoleDetailBody>(roleManagerId, 'POST', '/api/rbac/roles', {
      name,
      grants: [{ scope: 'panel', permissions: ['role.read'] }],
    });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    createdRoleIds.push(res.body.data.id);
    const stored = await prisma.role.findUnique({
      where: { id: res.body.data.id },
      include: { grants: true },
    });
    expect(stored?.name).toBe(name);
    expect(stored?.grants).toHaveLength(1);
    expect(stored?.grants[0]?.permissions).toEqual(['role.read']);
  });

  it('returns 409 ROLE_NAME_TAKEN for a duplicate role name, case-insensitively', async () => {
    const name = `rbac-routes-dupname-${suffix}`;
    const first = await api<RoleDetailBody>(rootId, 'POST', '/api/rbac/roles', {
      name,
      grants: [{ scope: 'panel', permissions: ['role.read'] }],
    });
    expect(first.status).toBe(201);
    createdRoleIds.push(first.body.data.id);

    const exact = await api(rootId, 'POST', '/api/rbac/roles', { name, grants: [] });
    expect(exact.status).toBe(409);
    expect(exact.body.code).toBe('ROLE_NAME_TAKEN');

    const mixedCase = await api(rootId, 'POST', '/api/rbac/roles', {
      name: name.toUpperCase(),
      grants: [],
    });
    expect(mixedCase.status).toBe(409);
    expect(mixedCase.body.code).toBe('ROLE_NAME_TAKEN');

    // No extra role rows were created by the rejected attempts.
    expect(await prisma.role.count({ where: { name: { equals: name, mode: 'insensitive' } } })).toBe(1);
  });

  it('keeps the legacy permissions column consistent with the grants it writes', async () => {
    const res = await api<RoleDetailBody>(rootId, 'POST', '/api/rbac/roles', {
      name: `rbac-routes-colconsistent-${suffix}`,
      grants: [
        { scope: 'panel', permissions: ['role.read'] },
        { scope: 'node', nodeId: null, permissions: ['node.read'] },
        { scope: 'node_servers', nodeId: null, permissions: ['server.start'] },
      ],
    });
    expect(res.status).toBe(201);
    createdRoleIds.push(res.body.data.id);
    const stored = await prisma.role.findUniqueOrThrow({
      where: { id: res.body.data.id },
      select: { permissions: true },
    });
    // Derived from the written grants (the /auth/me flatten): panel and
    // all-target server values are kept, the node-family value is stripped
    // because it pairs through assignments, never through the column.
    expect(stored.permissions.slice().sort()).toEqual(['role.read', 'server.start']);
  });

  it('denies creating a role with grants the editor does not hold (coverage)', async () => {
    const res = await api(roleManagerId, 'POST', '/api/rbac/roles', {
      name: `rbac-routes-escalate-${suffix}`,
      grants: [{ scope: 'panel', permissions: ['user.delete'] }],
    });
    expect(res.status).toBe(403);
    expect(res.body.detail).toContain('Cannot add, remove, or narrow access you do not hold');
  });

  it('denies administratorLevel and protected-class panel grants to a non-superuser', async () => {
    const adminLevel = await api(roleManagerId, 'POST', '/api/rbac/roles', {
      name: `rbac-routes-al-${suffix}`,
      administratorLevel: true,
      grants: [],
    });
    expect(adminLevel.status).toBe(403);
    expect(adminLevel.body.detail).toContain('superuser');
    // roleManager holds role.update itself, but protected-class grants are
    // superuser-only regardless of what the editor holds.
    const protectedGrant = await api(roleManagerId, 'POST', '/api/rbac/roles', {
      name: `rbac-routes-pg-${suffix}`,
      grants: [{ scope: 'panel', permissions: ['role.update'] }],
    });
    expect(protectedGrant.status).toBe(403);
    expect(protectedGrant.body.detail).toContain('superuser');
  });

  it('lets a superuser create an administratorLevel role', async () => {
    const res = await api<RoleDetailBody>(rootId, 'POST', '/api/rbac/roles', {
      name: `rbac-routes-root-al-${suffix}`,
      administratorLevel: true,
      grants: [],
    });
    expect(res.status).toBe(201);
    createdRoleIds.push(res.body.data.id);
    expect(res.body.data.administratorLevel).toBe(true);
  });

  it('validates role writes: missing name, retired permissions, unknown targets, ambiguous duplicate targets', async () => {
    const noName = await api(rootId, 'POST', '/api/rbac/roles', { grants: [] });
    expect(noName.status).toBe(400);
    expect(noName.body.code).toBe('VALIDATION_ERROR');

    const retired = await api(rootId, 'POST', '/api/rbac/roles', {
      name: `rbac-routes-retired-${suffix}`,
      grants: [{ scope: 'panel', permissions: ['admin.read'] }],
    });
    expect(retired.status).toBe(400);
    expect(retired.body.code).toBe('VALIDATION_ERROR');

    const badTarget = await api(rootId, 'POST', '/api/rbac/roles', {
      name: `rbac-routes-badtarget-${suffix}`,
      grants: [{ scope: 'node', nodeId: 'no-such-node', permissions: ['node.read'] }],
    });
    expect(badTarget.status).toBe(400);
    expect(badTarget.body.code).toBe('VALIDATION_ERROR');

    const duplicate = await api(rootId, 'POST', '/api/rbac/roles', {
      name: `rbac-routes-dup-${suffix}`,
      grants: [
        { scope: 'panel', permissions: ['role.read'] },
        { scope: 'panel', permissions: ['role.create'], expiresAt: '2027-01-01T00:00:00.000Z' },
      ],
    });
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.code).toBe('VALIDATION_ERROR');
    expect(duplicate.body.detail).toContain('only one expiry');
  });

  it('lets a superuser replace a role name and grants; replacements are diffs', async () => {
    const res = await api(rootId, 'PUT', `/api/rbac/roles/${editableRoleId}`, {
      name: `rbac-routes-renamed-${suffix}`,
      grants: [{ scope: 'panel', permissions: ['role.read', 'role.create'] }],
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const stored = await prisma.role.findUnique({
      where: { id: editableRoleId },
      include: { grants: true },
    });
    expect(stored?.name).toBe(`rbac-routes-renamed-${suffix}`);
    expect(stored?.grants).toHaveLength(1);
    const permissions = stored?.grants[0]?.permissions ?? [];
    expect([...permissions].sort()).toEqual(['role.create', 'role.read']);
  });

  it('denies a role.update holder narrowing grants they do not hold (removals need coverage too)', async () => {
    // editableRole currently holds panel [role.read, role.create] after the
    // previous test; roleManager holds both, so removing role.create is covered
    // but adding user.delete is not.
    const res = await api(roleManagerId, 'PUT', `/api/rbac/roles/${editableRoleId}`, {
      grants: [{ scope: 'panel', permissions: ['role.read', 'user.delete'] }],
    });
    expect(res.status).toBe(403);
    expect(res.body.detail).toContain('Cannot add, remove, or narrow access you do not hold');
  });

  it('lets a superuser edit a protected (administratorLevel) role', async () => {
    const res = await api(rootId, 'PUT', `/api/rbac/roles/${adminLevelRoleId}`, { description: 'root-edited' });
    expect(res.status).toBe(200);
    const stored = await prisma.role.findUnique({ where: { id: adminLevelRoleId } });
    expect(stored?.description).toBe('root-edited');
  });

  it('lets a role.update holder rename a role holding user.delete and add a covered permission while the unheld one stays untouched', async () => {
    const name = `rbac-routes-renameheld-${suffix}`;
    const created = await api<RoleDetailBody>(rootId, 'POST', '/api/rbac/roles', {
      name,
      grants: [{ scope: 'panel', permissions: ['user.delete', 'role.read'] }],
    });
    expect(created.status).toBe(201);
    const roleId = created.body.data.id;
    createdRoleIds.push(roleId);

    const renamed = await api(roleManagerId, 'PUT', `/api/rbac/roles/${roleId}`, {
      name: `${name}-renamed`,
    });
    expect(renamed.status).toBe(200);
    let stored = await prisma.role.findUniqueOrThrow({
      where: { id: roleId },
      include: { grants: true },
    });
    expect(stored.name).toBe(`${name}-renamed`);
    expect(stored.grants).toHaveLength(1);
    expect([...stored.grants[0]!.permissions].sort()).toEqual(['role.read', 'user.delete']);

    // roleManager holds role.create but not user.delete; only the added
    // permission needs coverage, so user.delete stays untouched.
    const added = await api(roleManagerId, 'PUT', `/api/rbac/roles/${roleId}`, {
      grants: [{ scope: 'panel', permissions: ['user.delete', 'role.read', 'role.create'] }],
    });
    expect(added.status).toBe(200);
    stored = await prisma.role.findUniqueOrThrow({
      where: { id: roleId },
      include: { grants: true },
    });
    expect([...stored.grants[0]!.permissions].sort()).toEqual(['role.create', 'role.read', 'user.delete']);
  });

  it('returns 409 ROLE_NAME_TAKEN when PUT renames a role to an existing name (exact and mixed case)', async () => {
    const nameA = `rbac-routes-putdup-a-${suffix}`;
    const nameB = `rbac-routes-putdup-b-${suffix}`;
    const a = await api<RoleDetailBody>(rootId, 'POST', '/api/rbac/roles', { name: nameA, grants: [] });
    expect(a.status).toBe(201);
    createdRoleIds.push(a.body.data.id);
    const b = await api<RoleDetailBody>(rootId, 'POST', '/api/rbac/roles', { name: nameB, grants: [] });
    expect(b.status).toBe(201);
    const roleBId = b.body.data.id;
    createdRoleIds.push(roleBId);

    const exact = await api(rootId, 'PUT', `/api/rbac/roles/${roleBId}`, { name: nameA });
    expect(exact.status).toBe(409);
    expect(exact.body.code).toBe('ROLE_NAME_TAKEN');

    const mixedCase = await api(rootId, 'PUT', `/api/rbac/roles/${roleBId}`, {
      name: nameA.toUpperCase(),
    });
    expect(mixedCase.status).toBe(409);
    expect(mixedCase.body.code).toBe('ROLE_NAME_TAKEN');

    // Rejected renames leave the stored name untouched.
    const stored = await prisma.role.findUniqueOrThrow({ where: { id: roleBId } });
    expect(stored.name).toBe(nameB);

    // A case-only rename of the same role is not a duplicate of itself.
    const selfCase = await api(rootId, 'PUT', `/api/rbac/roles/${roleBId}`, {
      name: nameB.toUpperCase(),
    });
    expect(selfCase.status).toBe(200);
  });

  it('does not persist or return retired admin aliases for a wildcard role round-trip', async () => {
    const created = await api<RoleDetailBody>(rootId, 'POST', '/api/rbac/roles', {
      name: `rbac-routes-star-${suffix}`,
      grants: [{ scope: 'panel', permissions: ['*'] }],
    });
    expect(created.status).toBe(201);
    const roleId = created.body.data.id;
    createdRoleIds.push(roleId);

    // Stored legacy column is derived from flattenGrantsForLegacy: '*' only.
    const stored = await prisma.role.findUniqueOrThrow({
      where: { id: roleId },
      select: { permissions: true, grants: { select: { scope: true, permissions: true } } },
    });
    expect(stored.permissions).toEqual(['*']);
    expect(stored.permissions).not.toContain('admin.write');
    expect(stored.permissions).not.toContain('admin.read');
    expect(stored.grants).toHaveLength(1);
    expect(stored.grants[0]).toMatchObject({ scope: 'panel', permissions: ['*'] });

    // Read-back stays identical (no retired aliases added by GET).
    const fetched = await api<{ success: boolean; data: { grants: Array<{ permissions: string[]; scope: string }> } }>(
      rootId,
      'GET',
      `/api/rbac/roles/${roleId}`,
    );
    expect(fetched.status).toBe(200);
    expect(fetched.body.data.grants).toHaveLength(1);
    expect(fetched.body.data.grants[0]?.permissions).toEqual(['*']);

    const replaced = await api(rootId, 'PUT', `/api/rbac/roles/${roleId}`, {
      grants: [{ scope: 'panel', permissions: ['*'] }],
    });
    expect(replaced.status).toBe(200);
    const afterRoundTrip = await prisma.role.findUniqueOrThrow({
      where: { id: roleId },
      select: { permissions: true },
    });
    expect(afterRoundTrip.permissions).toEqual(['*']);
  });
});

// ---------------------------------------------------------------------------
// Direct access: self-read versus other-user guards
// ---------------------------------------------------------------------------
describe('Direct access self-read versus other-user guards', () => {
  beforeEach(async () => {
    await setGrantsMode(true);
  });

  it('lets any user read their own Direct access with no permission at all', async () => {
    const res = await api<DirectAccessBody>(noPermsId, 'GET', `/api/rbac/users/${noPermsId}/direct-access`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.userId).toBe(noPermsId);
    expect(res.body.data.grants).toEqual([]);
    expect(res.body.data.migratedFrom).toEqual([]);
  });

  it('returns the personal role grants on self-read', async () => {
    const res = await api<DirectAccessBody>(directUserId, 'GET', `/api/rbac/users/${directUserId}/direct-access`);
    expect(res.status).toBe(200);
    expect(res.body.data.grants).toHaveLength(1);
    expect(res.body.data.grants[0]?.scope).toBe('node');
    expect(res.body.data.grants[0]?.nodeId).toBe(nodeId);
    expect(res.body.data.grants[0]?.permissions).toEqual(['node.read']);
  });

  it('denies reading another user without user.set_roles', async () => {
    const res = await api(noPermsId, 'GET', `/api/rbac/users/${directTargetId}/direct-access`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });

  it('allows a user.set_roles holder to read another (unprotected) user', async () => {
    const res = await api<DirectAccessBody>(roleManagerId, 'GET', `/api/rbac/users/${directTargetId}/direct-access`);
    expect(res.status).toBe(200);
    expect(res.body.data.userId).toBe(directTargetId);
  });

  it('requires a superuser to read a protected account, even with user.set_roles', async () => {
    const denied = await api(roleManagerId, 'GET', `/api/rbac/users/${protectedTargetId}/direct-access`);
    expect(denied.status).toBe(403);
    expect(denied.body.detail).toContain('superuser');
    const allowed = await api(rootId, 'GET', `/api/rbac/users/${protectedTargetId}/direct-access`);
    expect(allowed.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Direct access writes
// ---------------------------------------------------------------------------
describe('Direct access writes', () => {
  beforeEach(async () => {
    await setGrantsMode(true);
  });

  it('creates the personal role on first write and replaces grants on later writes', async () => {
    const created = await api<DirectWriteBody>(rootId, 'PUT', `/api/rbac/users/${directTargetId}/direct-access`, {
      grants: [{ scope: 'node', nodeId, permissions: ['node.read'] }],
    });
    expect(created.status).toBe(200);
    expect(created.body.success).toBe(true);
    expect(created.body.data.grants).toHaveLength(1);
    expect(created.body.data.grants[0]?.scope).toBe('node');

    let personal = await prisma.role.findUnique({
      where: { personalForUserId: directTargetId },
      include: { grants: true },
    });
    expect(personal).not.toBeNull();
    expect(personal?.grants).toHaveLength(1);
    expect(personal?.grants[0]?.scope).toBe('node');

    const replaced = await api<DirectWriteBody>(rootId, 'PUT', `/api/rbac/users/${directTargetId}/direct-access`, {
      grants: [{ scope: 'server', serverId: server1Id, permissions: ['server.read'] }],
    });
    expect(replaced.status).toBe(200);
    personal = await prisma.role.findUnique({
      where: { personalForUserId: directTargetId },
      include: { grants: true },
    });
    expect(personal?.grants).toHaveLength(1);
    expect(personal?.grants[0]?.scope).toBe('server');
    expect(personal?.grants[0]?.serverId).toBe(server1Id);
  });

  it('denies writing your own Direct access without user.set_roles (self-write is not exempt)', async () => {
    const res = await api(noPermsId, 'PUT', `/api/rbac/users/${noPermsId}/direct-access`, { grants: [] });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    expect(res.body.detail).toContain('user.set_roles');
  });

  it('denies grants the editor does not hold (coverage)', async () => {
    const res = await api(roleManagerId, 'PUT', `/api/rbac/users/${directTargetId}/direct-access`, {
      grants: [{ scope: 'panel', permissions: ['user.delete'] }],
    });
    expect(res.status).toBe(403);
    expect(res.body.detail).toContain('Cannot add, remove, or narrow access you do not hold');
  });

  it('denies protected-class panel grants to a non-superuser', async () => {
    const res = await api(roleManagerId, 'PUT', `/api/rbac/users/${directTargetId}/direct-access`, {
      grants: [{ scope: 'panel', permissions: ['settings.write'] }],
    });
    expect(res.status).toBe(403);
    expect(res.body.detail).toContain('superuser');
  });

  it('rejects retired permission values with 400 VALIDATION_ERROR', async () => {
    const res = await api(rootId, 'PUT', `/api/rbac/users/${directTargetId}/direct-access`, {
      grants: [{ scope: 'panel', permissions: ['admin.write'] }],
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('returns 404 USER_NOT_FOUND for an unknown target user', async () => {
    const res = await api(rootId, 'PUT', '/api/rbac/users/no-such-user/direct-access', { grants: [] });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('USER_NOT_FOUND');
  });
});

// ---------------------------------------------------------------------------
// Role assignment guards
// ---------------------------------------------------------------------------
describe('role assignment guards', () => {
  beforeEach(async () => {
    await setGrantsMode(true);
  });

  it('denies assignment without user.set_roles, including self-assignment', async () => {
    const other = await api(readerId, 'POST', `/api/rbac/users/${targetId}/roles/${readerRoleId}`);
    expect(other.status).toBe(403);
    expect(other.body.code).toBe('PERMISSION_DENIED');
    const self = await api(noPermsId, 'POST', `/api/rbac/users/${noPermsId}/roles/${readerRoleId}`);
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('PERMISSION_DENIED');
  });

  it('requires a superuser to assign a role to a protected account', async () => {
    const denied = await api(roleManagerId, 'POST', `/api/rbac/users/${protectedTargetId}/roles/${readerRoleId}`);
    expect(denied.status).toBe(403);
    expect(denied.body.detail).toContain('superuser');
    const allowed = await api(rootId, 'POST', `/api/rbac/users/${protectedTargetId}/roles/${readerRoleId}`);
    expect(allowed.status).toBe(200);
    expect(allowed.body.success).toBe(true);
    const removed = await api(rootId, 'DELETE', `/api/rbac/users/${protectedTargetId}/roles/${readerRoleId}`);
    expect(removed.status).toBe(200);
  });

  it('denies assigning a role whose grants the editor does not hold', async () => {
    const res = await api(roleManagerId, 'POST', `/api/rbac/users/${targetId}/roles/${powerfulRoleId}`);
    expect(res.status).toBe(403);
    expect(res.body.detail).toContain('Cannot add, remove, or narrow access you do not hold');
  });

  it('denies unassignment when the editor does not hold the removed grants', async () => {
    const assigned = await api(rootId, 'POST', `/api/rbac/users/${targetId}/roles/${powerfulRoleId}`);
    expect(assigned.status).toBe(200);
    const denied = await api(roleManagerId, 'DELETE', `/api/rbac/users/${targetId}/roles/${powerfulRoleId}`);
    expect(denied.status).toBe(403);
    expect(denied.body.detail).toContain('Cannot add, remove, or narrow access you do not hold');
    const removed = await api(rootId, 'DELETE', `/api/rbac/users/${targetId}/roles/${powerfulRoleId}`);
    expect(removed.status).toBe(200);
  });

  it('rejects personal roles and unknown roles on the assignment path with 404', async () => {
    const personal = await api(rootId, 'POST', `/api/rbac/users/${targetId}/roles/${personalRoleId}`);
    expect(personal.status).toBe(404);
    expect(personal.body.code).toBe('ROLE_NOT_FOUND');
    const missing = await api(rootId, 'POST', `/api/rbac/users/${targetId}/roles/no-such-role`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('ROLE_NOT_FOUND');
  });

  it('assigns and unassigns a role for a superuser, updating membership', async () => {
    const assigned = await api(rootId, 'POST', `/api/rbac/users/${targetId}/roles/${readerRoleId}`);
    expect(assigned.status).toBe(200);
    expect(assigned.body.success).toBe(true);
    let membership = await prisma.user.findUnique({
      where: { id: targetId },
      select: { roles: { select: { id: true } } },
    });
    expect(membership?.roles.map((role) => role.id)).toContain(readerRoleId);

    const removed = await api(rootId, 'DELETE', `/api/rbac/users/${targetId}/roles/${readerRoleId}`);
    expect(removed.status).toBe(200);
    membership = await prisma.user.findUnique({
      where: { id: targetId },
      select: { roles: { select: { id: true } } },
    });
    expect(membership?.roles.map((role) => role.id)).not.toContain(readerRoleId);
  });

  it('blocks removing the last active superuser holder (LAST_ADMIN_HOLDER) and rolls back', async () => {
    const res = await api(rootId, 'DELETE', `/api/rbac/users/${rootId}/roles/${rootRoleId}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LAST_ADMIN_HOLDER');
    const membership = await prisma.user.findUnique({
      where: { id: rootId },
      select: { roles: { select: { id: true } } },
    });
    expect(membership?.roles.map((role) => role.id)).toContain(rootRoleId);
  });

  it('ignores retained legacy wildcard columns when counting holders in grants mode', async () => {
    const legacyOnlyRole = await prisma.role.create({
      data: { name: `rbac-routes-legacy-star-${suffix}`, permissions: ['*'] },
    });
    roleIds.push(legacyOnlyRole.id);
    await createUser('legacy-star', legacyOnlyRole.id);

    const res = await api(rootId, 'DELETE', `/api/rbac/users/${rootId}/roles/${rootRoleId}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LAST_ADMIN_HOLDER');
  });
});

// ---------------------------------------------------------------------------
// Effective-access self/other-user visibility
// ---------------------------------------------------------------------------
describe('effective-access self visibility', () => {
  beforeEach(async () => {
    await setGrantsMode(true);
  });

  it('returns an empty access map for a user with no grants', async () => {
    const res = await api<EffectiveAccessBody>(noPermsId, 'GET', '/api/rbac/effective-access');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.userId).toBe(noPermsId);
    expect(res.body.data.superuser).toBe(false);
    expect(res.body.data.inventoryLimited).toBe(false);
    const roleRead = res.body.data.panel.find((row) => row.permission === 'role.read');
    expect(roleRead?.allowed).toBe(false);
    const serverIds = res.body.data.servers.map((row) => row.serverId);
    expect(serverIds).not.toContain(server1Id);
    expect(serverIds).not.toContain(server2Id);
    const nodeIds = res.body.data.nodes.map((row) => row.nodeId);
    expect(nodeIds).not.toContain(nodeId);
    expect(res.body.data.directAccess).toEqual([]);
  });

  it('marks a superuser and allows every panel permission on self-read', async () => {
    const res = await api<EffectiveAccessBody>(rootId, 'GET', '/api/rbac/effective-access');
    expect(res.status).toBe(200);
    expect(res.body.data.superuser).toBe(true);
    const roleRead = res.body.data.panel.find((row) => row.permission === 'role.read');
    expect(roleRead?.allowed).toBe(true);
    const serverIds = res.body.data.servers.map((row) => row.serverId);
    expect(serverIds).toContain(server1Id);
    expect(serverIds).toContain(server2Id);
  });

  it('applies a scoped API-key ceiling to self rows, inventory, and superuser state', async () => {
    const key = await prisma.apikey.create({
      data: {
        key: `rbac-routes-key-${nanoid(16)}`,
        userId: rootId,
        permissions: [],
        allPermissions: false,
        grants: [
          { scope: 'panel', nodeId: null, serverId: null, permissions: ['settings.read'], expiresAt: null },
          { scope: 'server', nodeId: null, serverId: server1Id, permissions: ['file.read'], expiresAt: null },
        ] as Prisma.InputJsonValue,
      },
    });
    try {
      const res = await api<EffectiveAccessBody>(
        rootId,
        'GET',
        '/api/rbac/effective-access',
        undefined,
        key.id,
      );
      expect(res.status).toBe(200);
      expect(res.body.data.superuser).toBe(false);
      expect(res.body.data.panel.find((row) => row.permission === 'settings.read')?.allowed).toBe(true);
      expect(res.body.data.panel.find((row) => row.permission === 'role.read')?.allowed).toBe(false);
      expect(res.body.data.servers.map((row) => row.serverId)).toEqual([server1Id]);
      const server = res.body.data.servers[0];
      expect(server?.permissions.find((row) => row.permission === 'file.read')?.allowed).toBe(true);
      expect(server?.permissions.some((row) => row.permission === 'server.read')).toBe(false);
      expect(res.body.data.nodes.map((row) => row.nodeId)).toEqual([nodeId]);
      expect(res.body.data.nodes[0]?.permissions).toEqual([]);
    } finally {
      await prisma.apikey.delete({ where: { id: key.id } }).catch(() => {});
      flushRbacResolver();
    }
  });

  it('shows owners their server with the owner implicit set (backup.pin/server.archive/server.suspend excluded)', async () => {
    const res = await api<EffectiveAccessBody>(viewerTargetId, 'GET', '/api/rbac/effective-access');
    expect(res.status).toBe(200);
    const serverRow = res.body.data.servers.find((row) => row.serverId === server2Id);
    expect(serverRow).toBeTruthy();
    const allowed = (serverRow?.permissions ?? []).map((row) => row.permission);
    expect(allowed).toContain('server.read');
    expect(allowed).toContain('server.share');
    expect(allowed).not.toContain('backup.pin');
    expect(allowed).not.toContain('server.archive');
    expect(allowed).not.toContain('server.suspend');
    const readRow = serverRow?.permissions.find((row) => row.permission === 'server.read');
    expect(readRow?.sources.some((source) => source.kind === 'owner')).toBe(true);
    // The host node is visible through the owned server, with no node grants.
    const nodeRow = res.body.data.nodes.find((row) => row.nodeId === nodeId);
    expect(nodeRow).toBeTruthy();
    expect(nodeRow?.permissions).toEqual([]);
  });

  it('reflects Direct access grants: node visible with node.read from a direct source', async () => {
    const res = await api<EffectiveAccessBody>(directUserId, 'GET', '/api/rbac/effective-access');
    expect(res.status).toBe(200);
    const nodeRow = res.body.data.nodes.find((row) => row.nodeId === nodeId);
    expect(nodeRow).toBeTruthy();
    const nodeRead = nodeRow?.permissions.find((row) => row.permission === 'node.read');
    expect(nodeRead?.allowed).toBe(true);
    expect(nodeRead?.sources.some((source) => source.kind === 'direct')).toBe(true);
    expect(res.body.data.directAccess).toHaveLength(1);
    expect(res.body.data.directAccess[0]?.scope).toBe('node');
    // A node grant makes the host node's server list visible but grants no
    // server permission; the rows remain visible with an empty permission set.
    const serverIds = res.body.data.servers.map((row) => row.serverId);
    expect(serverIds).toContain(server1Id);
    expect(serverIds).toContain(server2Id);
    const serverRead = res.body.data.servers
      .flatMap((row) => row.permissions)
      .filter((row) => row.permission === 'server.read' && row.allowed);
    expect(serverRead).toEqual([]);
    expect(res.body.data.servers.every((row) => row.permissions.length === 0)).toBe(true);
  });
});

describe('effective-access other-user visibility', () => {
  beforeEach(async () => {
    await setGrantsMode(true);
  });

  it('denies reading another user without user.read', async () => {
    const res = await api(noPermsId, 'GET', `/api/rbac/users/${viewerTargetId}/effective-access`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });

  it('limits inventory to what a non-superuser editor can see (inventoryLimited)', async () => {
    const res = await api<EffectiveAccessBody>(roleManagerId, 'GET', `/api/rbac/users/${viewerTargetId}/effective-access`);
    expect(res.status).toBe(200);
    expect(res.body.data.userId).toBe(viewerTargetId);
    expect(res.body.data.inventoryLimited).toBe(true);
    // Permission rows describe the TARGET, but the node/server inventory is
    // filtered by the EDITOR's visibility: roleManager sees no servers/nodes.
    const serverIds = res.body.data.servers.map((row) => row.serverId);
    expect(serverIds).not.toContain(server2Id);
    const nodeIds = res.body.data.nodes.map((row) => row.nodeId);
    expect(nodeIds).not.toContain(nodeId);
    const roleRead = res.body.data.panel.find((row) => row.permission === 'role.read');
    expect(roleRead?.allowed).toBe(false);
  });

  it('shows a superuser the full inventory with the target effective permissions', async () => {
    const res = await api<EffectiveAccessBody>(rootId, 'GET', `/api/rbac/users/${viewerTargetId}/effective-access`);
    expect(res.status).toBe(200);
    expect(res.body.data.inventoryLimited).toBe(false);
    const serverIds = res.body.data.servers.map((row) => row.serverId);
    // viewerTarget owns server2 (owner implicit set) and holds nothing on
    // server1, so only server2 carries permission rows.
    expect(serverIds).toContain(server2Id);
    expect(serverIds).not.toContain(server1Id);
    const serverRow = res.body.data.servers.find((row) => row.serverId === server2Id);
    const allowed = (serverRow?.permissions ?? []).map((row) => row.permission);
    expect(allowed).toContain('server.read');
    expect(allowed).not.toContain('backup.pin');
  });

  it('requires a superuser to read a protected account effective access', async () => {
    const denied = await api(roleManagerId, 'GET', `/api/rbac/users/${protectedTargetId}/effective-access`);
    expect(denied.status).toBe(403);
    expect(denied.body.detail).toContain('superuser');
    const allowed = await api<EffectiveAccessBody>(rootId, 'GET', `/api/rbac/users/${protectedTargetId}/effective-access`);
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.userId).toBe(protectedTargetId);
  });
});

// ---------------------------------------------------------------------------
// Migration endpoints (superuser-only state machine; rollback + audit logging
// added by the migration workstream). Checksum-mismatch and diff-refusal paths
// raise RbacMigrationError subclasses that production maps through
// mapHttpError (server.ts setErrorHandler); this bare inject app has no error
// handler, so those paths are deliberately not asserted here.
// ---------------------------------------------------------------------------
describe('migration endpoints', () => {
  beforeEach(async () => {
    // No active migration: the guard-ordering assertions must hold before any
    // migration-state handling, and the success cases below are read-only or
    // no-ops against this state.
    await setGrantsMode(false);
  });

  it('denies non-superusers with 403 before body or migration-state handling on every migration route', async () => {
    const reads: Array<[string, string]> = [
      [noPermsId, '/api/rbac/migration/status'],
      [roleManagerId, '/api/rbac/migration/plan'],
      [noPermsId, '/api/rbac/migration/review'],
    ];
    for (const [userId, url] of reads) {
      const res = await api(userId, 'GET', url);
      expect(res.status, url).toBe(403);
      expect(res.body.code, url).toBe('PERMISSION_DENIED');
      expect(res.body.detail, url).toContain('superuser');
    }
    // Malformed bodies on the write routes: 403, not 400 — assertSuperuser
    // runs before schema parsing and before any migration-state read.
    const writes: Array<[string, string, Record<string, unknown>]> = [
      [noPermsId, '/api/rbac/migration/apply', { checksum: 'not-a-checksum' }],
      [roleManagerId, '/api/rbac/migration/rollback', { checksum: 'not-a-checksum' }],
      [noPermsId, `/api/rbac/migration/notes/${NON_EXISTENT_ID}/dismiss`, { dismissed: 'yes' }],
      [roleManagerId, `/api/rbac/migration/quarantines/${NON_EXISTENT_ID}/restore`, { checksum: 'not-a-checksum' }],
      [noPermsId, `/api/rbac/migration/quarantines/${NON_EXISTENT_ID}/discard`, {}],
    ];
    for (const [userId, url, payload] of writes) {
      const res = await api(userId, 'POST', url, payload);
      expect(res.status, url).toBe(403);
      expect(res.body.code, url).toBe('PERMISSION_DENIED');
    }
  });

  it('denies non-superusers on migration routes in grants mode too (state-independent guard)', async () => {
    await setGrantsMode(true);
    const res = await api(roleManagerId, 'POST', '/api/rbac/migration/apply', { checksum: 'not-a-checksum' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });

  it('rejects malformed checksums with 400 for a superuser before any migration-state handling', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['/api/rbac/migration/apply', { checksum: 'not-a-checksum' }],
      ['/api/rbac/migration/apply', {}],
      ['/api/rbac/migration/apply', { checksum: 'A'.repeat(64) }], // lowercase hex only
      ['/api/rbac/migration/rollback', { checksum: 'xyz' }],
      [`/api/rbac/migration/quarantines/${NON_EXISTENT_ID}/restore`, { checksum: 'xyz' }],
      [`/api/rbac/migration/quarantines/${NON_EXISTENT_ID}/discard`, {}],
      [`/api/rbac/migration/notes/${NON_EXISTENT_ID}/dismiss`, { dismissed: 'yes' }],
    ];
    for (const [url, payload] of cases) {
      const res = await api(rootId, 'POST', url, payload);
      expect(res.status, url).toBe(400);
      expect(res.body.code, url).toBe('VALIDATION_ERROR');
    }
  });

  it('serves status, plan, and review reads to a superuser without mutating state', async () => {
    const status = await api<MigrationStatusBody>(rootId, 'GET', '/api/rbac/migration/status');
    expect(status.status).toBe(200);
    expect(status.body.success).toBe(true);
    expect(status.body.data.active).toBe(false);
    expect(status.body.data.version).toBe(0);
    expect(status.body.data.canRollback).toBe(false);

    const plan = await api<MigrationPlanBody>(rootId, 'GET', '/api/rbac/migration/plan');
    expect(plan.status).toBe(200);
    expect(plan.body.success).toBe(true);
    expect(plan.body.data.checksum).toMatch(/^[0-9a-f]{64}$/);

    const review = await api<MigrationReviewBody>(rootId, 'GET', '/api/rbac/migration/review');
    expect(review.status).toBe(200);
    expect(review.body.success).toBe(true);
    expect(Array.isArray(review.body.data.notes)).toBe(true);
    expect(Array.isArray(review.body.data.quarantines)).toBe(true);
  });

  it('rolls back as an audited no-op when no migration is active', async () => {
    // Well-formed checksum, no active marker: rollbackRbacMigration returns
    // without touching grants. The route still flushes caches, re-syncs the
    // derived User.role column of the fixture users, and writes an audit row
    // (the parent-added audit logging) — all removed with the fixtures in
    // afterAll.
    const res = await api<MigrationStatusBody>(rootId, 'POST', '/api/rbac/migration/rollback', { checksum: '0'.repeat(64) });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.active).toBe(false);
    const audit = await prisma.auditLog.findFirst({
      where: { userId: rootId, action: 'rbac.migration.rollback', resourceId: 'security' },
      orderBy: { timestamp: 'desc' },
    });
    expect(audit).not.toBeNull();
  });
});
