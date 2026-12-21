/**
 * Catalyst - RBAC System Tests
 *
 * Comprehensive tests for the Role-Based Access Control system.
 * Tests permission checking, role management, and route protection.
 */

import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { flushPermissionsCache } from '../lib/permissions-catalog.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { hasPermission, hasAnyPermission, hasAllPermissions, getUserPermissions, getUserRoles, parseScopedPermission } from '../lib/permissions.js';

// Prisma v7: pass config directly to avoid instanceof mismatch in hoisted pnpm layouts
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });

const prisma = new PrismaClient({
  adapter,
  log: ["error"],
});

let rbacNodeId: string;
let rbacLocationId: string;

// Pre-clean fixed-name fixtures so a crashed earlier run cannot poison this
// one with a unique-constraint violation (P2002) before the suite starts.
beforeAll(async () => {
  await prisma.user.deleteMany({
    where: {
      OR: [
        {
          email: {
            in: [
              'rbac-test@example.com',
              'rbac-any-test@example.com',
              'rbac-all-test@example.com',
              'rbac-get-perms@example.com',
              'rbac-get-roles@example.com',
            ],
          },
        },
        {
          username: {
            in: ['rbactest', 'rbacanytest', 'rbacalltest', 'rbacgetperms', 'rbacgetroles'],
          },
        },
      ],
    },
  });
  await prisma.role.deleteMany({
    where: {
      name: {
        in: [
          'TestAdmin',
          'TestModerator',
          'TestScoped',
          'TestExtra',
          'TestLimited',
          'TestLimitedAll',
          'TestRole1',
          'TestRole2',
          'TestRole3',
          'TestGetRoles1',
          'TestGetRoles2',
        ],
      },
    },
  });

  const location = await prisma.location.create({
    data: { name: `rbac-test-location-${Date.now()}` },
  });
  rbacLocationId = location.id;
  const node = await prisma.node.create({
    data: {
      name: `rbac-test-node-${Date.now()}`,
      hostname: 'rbac-test-node',
      publicAddress: '10.99.0.20',
      secret: `rbac-test-secret-${Date.now()}`,
      maxMemoryMb: 8192,
      maxCpuCores: 4,
      locationId: rbacLocationId,
    },
  });
  rbacNodeId = node.id;
});

afterAll(async () => {
  if (rbacNodeId) await prisma.node.delete({ where: { id: rbacNodeId } }).catch(() => {});
  if (rbacLocationId) await prisma.location.delete({ where: { id: rbacLocationId } }).catch(() => {});
});

describe('RBAC - Permission Utilities', () => {
  describe('parseScopedPermission', () => {
    it('should parse permission without scope', () => {
      const result = parseScopedPermission('node.read');
      expect(result).toEqual({ permission: 'node.read', resourceId: undefined });
    });

    it('should parse permission with scope', () => {
      const result = parseScopedPermission('node.delete:node_abc123');
      expect(result).toEqual({ permission: 'node.delete', resourceId: 'node_abc123' });
    });

    it('should parse permission with empty scope after colon', () => {
      const result = parseScopedPermission('node.delete:');
      expect(result).toEqual({ permission: 'node.delete', resourceId: undefined });
    });

    it('should parse wildcard permission', () => {
      const result = parseScopedPermission('*');
      expect(result).toEqual({ permission: '*', resourceId: undefined });
    });

    it('should parse permission with multiple colons (resource ID contains colon)', () => {
      const result = parseScopedPermission('server.delete:namespace:resource');
      expect(result).toEqual({ permission: 'server.delete', resourceId: 'namespace:resource' });
    });
  });

  describe('hasPermission - Permission Matching Logic', () => {
    let testUserId: string;
    let adminRole: { id: string };
    let moderatorRole: { id: string };
    let scopedRole: { id: string };

    // These tests mutate role assignments directly via Prisma, bypassing
    // the app-level mutation paths that invalidate the permission cache —
    // clear it before every assertion-bearing test.
    beforeEach(() => {
      flushPermissionsCache();
    });

    beforeAll(async () => {
      // Create test user
      const user = await prisma.user.create({
        data: {
          email: 'rbac-test@example.com',
          username: 'rbactest',
          name: 'RBAC Test',
          emailVerified: true,
        },
      });
      testUserId = user.id;

      // Create Administrator role with wildcard
      adminRole = await prisma.role.create({
        data: {
          name: 'TestAdmin',
          description: 'Admin role for testing',
          permissions: ['*'],
        },
      });

      // Create Moderator role
      moderatorRole = await prisma.role.create({
        data: {
          name: 'TestModerator',
          description: 'Moderator role for testing',
          permissions: [
            'node.read',
            'node.update',
            'node.view_stats',
            'location.read',
            'template.read',
            'server.read',
            'server.start',
            'server.stop',
          ],
        },
      });

      // Create scoped role (can only manage specific node)
      scopedRole = await prisma.role.create({
        data: {
          name: 'TestScoped',
          description: 'Scoped role for testing',
          permissions: ['node.delete:test-node-123'],
        },
      });

      await prisma.nodeAssignment.create({
        data: { nodeId: rbacNodeId, userId: testUserId },
      });
    });

    afterAll(async () => {
      // Cleanup
      if (testUserId) await prisma.user.delete({ where: { id: testUserId } });
      await prisma.role.deleteMany({
        where: { name: { in: ['TestAdmin', 'TestModerator', 'TestScoped'] } },
      });
    });

    it('should grant access with wildcard permission (*)', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { connect: { id: adminRole.id } } },
      });

      const result = await hasPermission(prisma, testUserId, 'any.permission');
      expect(result).toBe(true);
    });

    it('should grant access for exact permission match on the assigned node', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [{ id: moderatorRole.id }] } },
      });

      const result = await hasPermission(prisma, testUserId, 'node.read', rbacNodeId);
      expect(result).toBe(true);
      expect(await hasPermission(prisma, testUserId, 'node.read')).toBe(false);
      expect(await hasPermission(prisma, testUserId, 'node.read', 'other-node-456')).toBe(false);
    });

    it('should deny access for non-existent permission', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [{ id: moderatorRole.id }] } },
      });

      const result = await hasPermission(prisma, testUserId, 'server.delete');
      expect(result).toBe(false);
    });

    it('should grant access for scoped permission when checking specific resource', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [{ id: scopedRole.id }] } },
      });

      const result = await hasPermission(prisma, testUserId, 'node.delete', 'test-node-123');
      expect(result).toBe(true);
    });

    it('should deny access for scoped permission when checking different resource', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [{ id: scopedRole.id }] } },
      });

      const result = await hasPermission(prisma, testUserId, 'node.delete', 'other-node-456');
      expect(result).toBe(false);
    });

    it('should deny access for scoped permission when checking without resource ID', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [{ id: scopedRole.id }] } },
      });

      const result = await hasPermission(prisma, testUserId, 'node.delete');
      expect(result).toBe(false);
    });

    it('should return false for user with no roles', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [] } },
      });

      const result = await hasPermission(prisma, testUserId, 'node.read');
      expect(result).toBe(false);
    });

    it('should aggregate permissions from multiple roles', async () => {
      // Create another role with different permissions
      const extraRole = await prisma.role.create({
        data: {
          name: 'TestExtra',
          description: 'Extra permissions',
          permissions: ['server.delete'],
        },
      });

      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [{ id: moderatorRole.id }, { id: extraRole.id }] } },
      });

      const hasRead = await hasPermission(prisma, testUserId, 'server.read');
      const hasDelete = await hasPermission(prisma, testUserId, 'server.delete');

      expect(hasRead).toBe(true); // From moderator role
      expect(hasDelete).toBe(true); // From extra role

      // Cleanup
      if (extraRole.id) await prisma.role.delete({ where: { id: extraRole.id } });
    });
  });

  describe('hasAnyPermission', () => {
    let testUserId: string;
    let limitedRole: { id: string };

    beforeAll(async () => {
      const user = await prisma.user.create({
        data: {
          email: 'rbac-any-test@example.com',
          username: 'rbacanytest',
          name: 'RBAC Any Test',
          emailVerified: true,
        },
      });
      testUserId = user.id;

      limitedRole = await prisma.role.create({
        data: {
          name: 'TestLimited',
          description: 'Limited permissions',
          permissions: ['node.read', 'server.read'],
        },
      });
      await prisma.nodeAssignment.create({
        data: { nodeId: rbacNodeId, userId: testUserId },
      });
    });

    afterAll(async () => {
      if (testUserId) await prisma.user.delete({ where: { id: testUserId } });
      if (limitedRole.id) await prisma.role.delete({ where: { id: limitedRole.id } });
    });

    it('should return true if user has any of the required permissions', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { connect: { id: limitedRole.id } } },
      });

      const result = await hasAnyPermission(prisma, testUserId, ['server.delete', 'server.read']);
      expect(result).toBe(true);
      expect(await hasAnyPermission(prisma, testUserId, ['node.read'], rbacNodeId)).toBe(true);
    });

    it('should return false if user has none of the required permissions', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { connect: { id: limitedRole.id } } },
      });

      const result = await hasAnyPermission(prisma, testUserId, ['server.delete', 'server.create']);
      expect(result).toBe(false);
    });

    it('should return true when checking single permission user has', async () => {
      const result = await hasAnyPermission(prisma, testUserId, ['node.read'], rbacNodeId);
      expect(result).toBe(true);
    });
  });

  describe('hasAllPermissions', () => {
    let testUserId: string;
    let limitedRole: { id: string };

    beforeAll(async () => {
      const user = await prisma.user.create({
        data: {
          email: 'rbac-all-test@example.com',
          username: 'rbacalltest',
          name: 'RBAC All Test',
          emailVerified: true,
        },
      });
      testUserId = user.id;

      limitedRole = await prisma.role.create({
        data: {
          name: 'TestLimitedAll',
          description: 'Limited permissions for hasAll test',
          permissions: ['node.read', 'server.read'],
        },
      });
      await prisma.nodeAssignment.create({
        data: { nodeId: rbacNodeId, userId: testUserId },
      });
    });

    afterAll(async () => {
      if (testUserId) await prisma.user.delete({ where: { id: testUserId } });
      if (limitedRole.id) await prisma.role.delete({ where: { id: limitedRole.id } });
    });

    it('should return true when user has all required permissions', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { connect: { id: limitedRole.id } } },
      });

      const result = await hasAllPermissions(prisma, testUserId, ['node.read', 'node.view_stats'], rbacNodeId);
      expect(result).toBe(true);
      expect(await hasAllPermissions(prisma, testUserId, ['server.read'])).toBe(true);
    });

    it('should return false when user has only some required permissions', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { connect: { id: limitedRole.id } } },
      });

      const result = await hasAllPermissions(prisma, testUserId, ['node.read', 'node.delete'], rbacNodeId);
      expect(result).toBe(false);
    });
  });

  describe('getUserPermissions', () => {
    let testUserId: string;
    let role1: { id: string };
    let role2: { id: string };

    beforeEach(() => {
      flushPermissionsCache();
    });

    beforeAll(async () => {
      const user = await prisma.user.create({
        data: {
          email: 'rbac-get-perms@example.com',
          username: 'rbacgetperms',
          name: 'RBAC Get Perms',
          emailVerified: true,
        },
      });
      testUserId = user.id;

      role1 = await prisma.role.create({
        data: {
          name: 'TestRole1',
          permissions: ['node.read', 'node.update'],
        },
      });

      role2 = await prisma.role.create({
        data: {
          name: 'TestRole2',
          permissions: ['server.read', 'server.start'],
        },
      });
      await prisma.nodeAssignment.create({
        data: { nodeId: rbacNodeId, userId: testUserId },
      });
    });

    afterAll(async () => {
      if (testUserId) await prisma.user.delete({ where: { id: testUserId } });
      await prisma.role.deleteMany({ where: { id: { in: [role1.id, role2.id] } } });
    });

    it('should aggregate permissions from all roles', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [{ id: role1.id }, { id: role2.id }] } },
      });

      const permissions = await getUserPermissions(prisma, testUserId);

      expect(permissions).toBeInstanceOf(Set);
      // Assignment-paired node grants are targeted and must not leak into the
      // flat compatibility set, where old consumers could widen them globally.
      expect(permissions.has('node.read')).toBe(false);
      expect(permissions.has('node.update')).toBe(false);
      expect(await hasPermission(prisma, testUserId, 'node.read', rbacNodeId)).toBe(true);
      expect(await hasPermission(prisma, testUserId, 'node.update', rbacNodeId)).toBe(true);
      expect(permissions.has('server.read')).toBe(true);
      expect(permissions.has('server.start')).toBe(true);
    });

    it('should handle duplicate permissions across roles', async () => {
      const role3 = await prisma.role.create({
        data: {
          name: 'TestRole3',
          permissions: ['server.read'], // Duplicate
        },
      });

      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { connect: { id: role3.id } } },
      });

      const permissions = await getUserPermissions(prisma, testUserId);

      expect(permissions.has('server.read')).toBe(true);
      // Count the actual number of unique permissions
      const uniquePerms = Array.from(permissions);
      const serverReadCount = uniquePerms.filter(p => p === 'server.read').length;
      expect(serverReadCount).toBe(1); // Should be deduplicated

      if (role3.id) await prisma.role.delete({ where: { id: role3.id } });
    });

    it('should return empty set for user with no roles', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [] } },
      });

      const permissions = await getUserPermissions(prisma, testUserId);

      expect(permissions.size).toBe(0);
    });
  });

  describe('getUserRoles', () => {
    let testUserId: string;
    let role1: { id: string };
    let role2: { id: string };

    beforeAll(async () => {
      const user = await prisma.user.create({
        data: {
          email: 'rbac-get-roles@example.com',
          username: 'rbacgetroles',
          name: 'RBAC Get Roles',
          emailVerified: true,
        },
      });
      testUserId = user.id;

      role1 = await prisma.role.create({
        data: {
          name: 'TestGetRoles1',
          description: 'First test role',
          permissions: ['node.read'],
        },
      });

      role2 = await prisma.role.create({
        data: {
          name: 'TestGetRoles2',
          description: 'Second test role',
          permissions: ['server.read'],
        },
      });
    });

    afterAll(async () => {
      if (testUserId) await prisma.user.delete({ where: { id: testUserId } });
      await prisma.role.deleteMany({ where: { id: { in: [role1.id, role2.id] } } });
    });

    it('should return all user roles with their details', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [{ id: role1.id }, { id: role2.id }] } },
      });

      const roles = await getUserRoles(prisma, testUserId);

      expect(roles).toHaveLength(2);

      // Find each role by ID to avoid ordering issues
      const role1Found = roles.find((r: any) => r.id === role1.id);
      const role2Found = roles.find((r: any) => r.id === role2.id);

      expect(role1Found).toMatchObject({
        id: role1.id,
        name: 'TestGetRoles1',
        description: 'First test role',
        permissions: ['node.read'],
      });
      expect(role2Found).toMatchObject({
        id: role2.id,
        name: 'TestGetRoles2',
        description: 'Second test role',
        permissions: ['server.read'],
      });
    });

    it('should return empty array for user with no roles', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [] } },
      });

      const roles = await getUserRoles(prisma, testUserId);

      expect(roles).toEqual([]);
    });
  });
});

describe('RBAC - Permission Categories and Presets', () => {
  it('PERMISSION_CATEGORIES should have all required categories', async () => {
    // Canonical catalog (the stale duplicate in lib/permissions.ts was
    // removed in wave 1).
    const { PERMISSION_CATEGORIES } = await import('../lib/permissions-catalog.js');

    const categoryLabels = PERMISSION_CATEGORIES.map((cat) => cat.label);
    expect(categoryLabels).toContain('Servers');
    expect(categoryLabels).toContain('Nodes');
    expect(categoryLabels).toContain('Locations');
    expect(categoryLabels).toContain('Templates');
    expect(categoryLabels).toContain('Users');
    expect(categoryLabels).toContain('Roles');
    expect(categoryLabels).toContain('Backups');
    expect(categoryLabels).toContain('Files');
    expect(categoryLabels).toContain('Console');
    expect(categoryLabels).toContain('Databases');
    expect(categoryLabels).toContain('Alerts');
    expect(categoryLabels).toContain('API Keys');
    expect(categoryLabels).toContain('Server Content');
    expect(categoryLabels).toContain('Panel Operations');
  });

  it('PERMISSION_CATEGORIES should have valid permissions for each category', async () => {
    const { PERMISSION_CATEGORIES } = await import('../lib/permissions-catalog.js');

    const nodeCat = PERMISSION_CATEGORIES.find((cat) => cat.id === 'nodes');
    expect(nodeCat?.permissions.map((p) => p.value)).toEqual([
      'node.read', 'node.create', 'node.update', 'node.delete',
      'node.view_stats', 'node.manage_allocation', 'node.assign',
      'node.server_manage', 'node.agent_control',
    ]);

    const serverCat = PERMISSION_CATEGORIES.find((cat) => cat.id === 'servers');
    expect(serverCat?.permissions.map((p) => p.value)).toEqual([
      'server.read', 'server.create', 'server.start', 'server.stop',
      'server.delete', 'server.suspend', 'server.share', 'server.transfer', 'server.schedule',
      'server.update', 'server.startup', 'server.resources',
      'server.install', 'server.reinstall', 'server.rebuild',
      'server.clone', 'server.kill', 'server.network', 'server.storage',
      'server.archive', 'server.migrate',
    ]);
  });

  it('PERMISSION_PRESETS should have all required presets', async () => {
    const { PERMISSION_PRESETS } = await import('../lib/permissions.js');

    expect(PERMISSION_PRESETS).toHaveProperty('administrator');
    expect(PERMISSION_PRESETS).toHaveProperty('moderator');
    expect(PERMISSION_PRESETS).toHaveProperty('user');
    expect(PERMISSION_PRESETS).toHaveProperty('support');

    expect(PERMISSION_PRESETS.administrator.permissions).toEqual(['*']);
    // Wave 1 vocabulary: moderator carries the node-manage split value and
    // the kill split; support gains the diagnostics download capability.
    expect(PERMISSION_PRESETS.moderator.permissions).toContain('node.server_manage');
    expect(PERMISSION_PRESETS.moderator.permissions).toContain('server.kill');
    expect(PERMISSION_PRESETS.support.permissions).toContain('diagnostics.download');
    expect(PERMISSION_PRESETS.user.permissions).toEqual(['server.read']);
  });
});

describe('RBAC - Role Model Integration', () => {
  let testUserId: string;
  let testRoleId: string;

  beforeEach(async () => {
    // Create test user
    const user = await prisma.user.create({
      data: {
        email: `test-${Date.now()}@example.com`,
        username: `testuser${Date.now()}`,
        name: `Test User ${Date.now()}`,
        emailVerified: true,
      },
    });
    testUserId = user.id;

    // Create test role
    const role = await prisma.role.create({
      data: {
        name: `TestRole-${Date.now()}`,
        description: 'Test role',
        permissions: ['node.read', 'server.read'],
      },
    });
    testRoleId = role.id;
  });

  afterEach(async () => {
    // Cleanup
    if (testUserId) {
      await prisma.user.delete({ where: { id: testUserId } }).catch(() => {});
    }
    if (testRoleId) {
      await prisma.role.delete({ where: { id: testRoleId } }).catch(() => {});
    }
  });

  describe('Role Assignment', () => {
    it('should assign role to user', async () => {
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { connect: { id: testRoleId } } },
      });

      const userWithRole = await prisma.user.findUnique({
        where: { id: testUserId },
        include: { roles: true },
      });

      expect(userWithRole?.roles).toHaveLength(1);
      expect(userWithRole?.roles[0].id).toBe(testRoleId);
    });

    it('should remove role from user', async () => {
      // First assign
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { connect: { id: testRoleId } } },
      });

      // Then remove
      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { disconnect: { id: testRoleId } } },
      });

      const userWithoutRole = await prisma.user.findUnique({
        where: { id: testUserId },
        include: { roles: true },
      });

      expect(userWithoutRole?.roles).toHaveLength(0);
    });

    it('should handle multiple roles assigned to user', async () => {
      const role2 = await prisma.role.create({
        data: {
          name: `TestRole2-${Date.now()}`,
          permissions: ['server.delete'],
        },
      });

      await prisma.user.update({
        where: { id: testUserId },
        data: { roles: { set: [{ id: testRoleId }, { id: role2.id }] } },
      });

      const userWithRoles = await prisma.user.findUnique({
        where: { id: testUserId },
        include: { roles: true },
      });

      expect(userWithRoles?.roles).toHaveLength(2);

      if (role2.id) await prisma.role.delete({ where: { id: role2.id } });
    });
  });

  describe('Role Permissions Update', () => {
    it('should update role permissions', async () => {
      const newPermissions = ['node.read', 'node.create', 'node.delete'];

      await prisma.role.update({
        where: { id: testRoleId },
        data: { permissions: newPermissions },
      });

      const updatedRole = await prisma.role.findUnique({
        where: { id: testRoleId },
      });

      expect(updatedRole?.permissions).toEqual(newPermissions);
    });

    it('should add permission to existing role', async () => {
      const initialPerms = await prisma.role.findUnique({
        where: { id: testRoleId },
        select: { permissions: true },
      });

      const newPermissions = [...(initialPerms?.permissions || []), 'node.create'];

      await prisma.role.update({
        where: { id: testRoleId },
        data: { permissions: newPermissions },
      });

      const updatedRole = await prisma.role.findUnique({
        where: { id: testRoleId },
      });

      expect(updatedRole?.permissions).toContain('node.create');
    });

    it('should remove permission from role', async () => {
      const newPermissions = ['server.read'];

      await prisma.role.update({
        where: { id: testRoleId },
        data: { permissions: newPermissions },
      });

      const updatedRole = await prisma.role.findUnique({
        where: { id: testRoleId },
      });

      expect(updatedRole?.permissions).not.toContain('node.read');
      expect(updatedRole?.permissions).toEqual(['server.read']);
    });
  });
});

// Run tests
describe('RBAC - Full Permission Coverage', () => {
  const allExpectedPermissions = [
    // Server
    'server.read', 'server.create', 'server.start', 'server.stop',
    'server.delete', 'server.suspend', 'server.transfer', 'server.schedule',
    'server.update', 'server.startup', 'server.resources',
    'server.install', 'server.reinstall', 'server.rebuild',
    'server.clone', 'server.kill', 'server.network', 'server.storage',
    'server.archive', 'server.migrate',
    // Node
    'node.read', 'node.create', 'node.update', 'node.delete',
    'node.view_stats', 'node.manage_allocation', 'node.assign',
    'node.server_manage', 'node.agent_control',
    // Location
    'location.read', 'location.create', 'location.update', 'location.delete',
    // Template
    'template.read', 'template.create', 'template.update', 'template.delete',
    // User
    'user.read', 'user.create', 'user.update', 'user.delete',
    'user.ban', 'user.unban', 'user.set_roles',
    // Role
    'role.read', 'role.create', 'role.update', 'role.delete',
    // Backup
    'backup.read', 'backup.create', 'backup.delete', 'backup.restore', 'backup.download',
    'backup.pin',
    // Files
    'file.read', 'file.write',
    // Console
    'console.read', 'console.write',
    // Database
    'database.create', 'database.read', 'database.delete', 'database.rotate',
    // Alerts
    'alert.read', 'alert.create', 'alert.update', 'alert.delete',
    // Admin
    'admin.read', 'admin.write', 'apikey.manage',
    'apikey.read', 'apikey.write',
    // Server content
    'mods.manage', 'plugins.manage',
    // Panel operations
    'migration.manage', 'update.trigger', 'diagnostics.download',
  ];

  it('all expected permissions should be defined in permission enum', async () => {
    const { Permission } = await import('../shared-types.js');

    const permissionValues = Object.values(Permission);

    for (const perm of allExpectedPermissions) {
      expect(permissionValues).toContain(perm);
    }
  });

  it('permission enum should have no extra unexpected permissions', async () => {
    const { Permission } = await import('../shared-types.js');

    const permissionValues = Object.values(Permission);
    const expectedSet = new Set(allExpectedPermissions);

    for (const perm of permissionValues) {
      expect(expectedSet).toContain(perm);
    }
  });
});

describe('RBAC - Default Roles Validation', () => {
  let defaultAdminRoleId: string;
  // Dedicated fixture user — never create/mutate/delete admin@example.com
  // (that account is optional dev seed only; CI starts from an empty DB).
  let fixtureAdminUserId: string | undefined;
  const fixtureAdminEmail = `rbac-default-admin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;

  beforeAll(async () => {
    // Seed the default roles that the seed script would create.
    // In CI the DB is empty, so we create them here.
    const adminRole = await prisma.role.upsert({
      where: { name: 'Administrator' },
      update: {},
      create: {
        name: 'Administrator',
        description: 'Full access to all resources',
        permissions: ['*'],
      },
    });
    defaultAdminRoleId = adminRole.id;

    await prisma.role.upsert({
      where: { name: 'Moderator' },
      update: {},
      create: {
        name: 'Moderator',
        description: 'Limited management access',
        permissions: [
          'node.read',
          'node.update',
          'node.view_stats',
          'location.read',
          'template.read',
          'server.read',
          'server.start',
          'server.stop',
        ],
      },
    });

    await prisma.role.upsert({
      where: { name: 'User' },
      update: {},
      create: {
        name: 'User',
        description: 'Basic user permissions',
        permissions: ['server.read'],
      },
    });

    // Prove Administrator can be attached to a real user without relying on
    // the optional dev seed account (admin@example.com is absent in CI).
    const fixtureAdmin = await prisma.user.create({
      data: {
        email: fixtureAdminEmail,
        username: `rbacdefadmin${Date.now().toString(36)}`,
        name: 'RBAC Default Admin Fixture',
        emailVerified: true,
        roles: {
          connect: { id: defaultAdminRoleId },
        },
      },
    });
    fixtureAdminUserId = fixtureAdmin.id;
  });

  afterAll(async () => {
    if (fixtureAdminUserId) {
      await prisma.user.delete({ where: { id: fixtureAdminUserId } }).catch(() => undefined);
    }
    // Roles stay — shared defaults used by other suites / seed scripts.
    // Never touch admin@example.com from this suite.
  });

  it('should verify default roles exist with correct structure', async () => {
    const roles = await prisma.role.findMany({
      where: {
        name: { in: ['Administrator', 'Moderator', 'User'] },
      },
    });

    expect(roles.length).toBeGreaterThanOrEqual(3);

    const adminRole = roles.find((r) => r.name === 'Administrator');
    expect(adminRole?.permissions).toContain('*');

    const moderatorRole = roles.find((r) => r.name === 'Moderator');
    expect(moderatorRole?.permissions).toContain('node.read');
    expect(moderatorRole?.permissions).toContain('server.start');

    const userRole = roles.find((r) => r.name === 'User');
    expect(userRole?.permissions).toContain('server.read');
  });

  it('should grant Administrator role to a user and resolve via relation', async () => {
    expect(fixtureAdminUserId).toBeDefined();
    const adminUser = await prisma.user.findUnique({
      where: { id: fixtureAdminUserId as string },
      include: { roles: true },
    });

    expect(adminUser).toBeDefined();
    expect(adminUser?.email).toBe(fixtureAdminEmail);
    expect(adminUser?.roles.some((r) => r.name === 'Administrator')).toBe(true);
    expect(adminUser?.roles.some((r) => r.id === defaultAdminRoleId)).toBe(true);
  });
});

console.log('RBAC Tests loaded successfully');
