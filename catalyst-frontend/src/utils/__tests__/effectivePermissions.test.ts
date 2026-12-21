import { describe, expect, it } from 'vitest';
import type { EffectiveAccessResponse } from '@/services/api/rbac';
import { effectivePermissionAllowed, effectivePermissionFamily } from '../effectivePermissions';

function access(overrides: Partial<EffectiveAccessResponse> = {}): EffectiveAccessResponse {
  return {
    userId: 'user1',
    superuser: false,
    panel: [],
    nodes: [],
    servers: [],
    directAccess: [],
    migratedFrom: [],
    inventoryLimited: false,
    ...overrides,
  };
}

describe('effectivePermissionAllowed', () => {
  it('does not turn targeted grants into global panel permissions', () => {
    const document = access({
      nodes: [{
        nodeId: 'node1',
        nodeName: 'Node 1',
        permissions: [{ permission: 'node.read', allowed: true }],
      }],
      servers: [{
        serverId: 'server1',
        serverName: 'Server 1',
        nodeId: 'node1',
        permissions: [{ permission: 'server.read', allowed: true }],
      }],
    });

    expect(effectivePermissionAllowed(document, [], ['node.read'], { includeTargets: false })).toBe(false);
    expect(effectivePermissionAllowed(document, [], ['server.read'], { includeTargets: false })).toBe(false);
    expect(effectivePermissionAllowed(document, [], ['node.read'], { target: { nodeId: 'node1' } })).toBe(true);
    expect(effectivePermissionAllowed(document, [], ['node.read'], { target: { nodeId: 'node2' } })).toBe(false);
    expect(effectivePermissionAllowed(document, [], ['server.read'], { target: { nodeId: 'node1' } })).toBe(true);
    expect(effectivePermissionAllowed(document, [], ['server.read'], { target: { nodeId: 'node2' } })).toBe(false);
  });

  it('uses only the key-intersected compatibility array for unknown plugin tokens', () => {
    const document = access({
      directAccess: [{
        scope: 'panel',
        nodeId: null,
        serverId: null,
        permissions: ['plugin.secret'],
        expiresAt: null,
      }],
    });

    expect(effectivePermissionFamily('plugin.secret')).toBe('unknown');
    expect(effectivePermissionAllowed(document, [], ['plugin.secret'], { scope: 'panel' })).toBe(false);
    expect(effectivePermissionAllowed(document, ['plugin.secret'], ['plugin.secret'], { scope: 'panel' })).toBe(true);
  });

  it('does not use the compatibility array to widen canonical targeted checks', () => {
    const document = access({
      servers: [{
        serverId: 'server1',
        serverName: 'Server 1',
        nodeId: 'node1',
        permissions: [{ permission: 'file.read', allowed: true }],
      }],
    });

    expect(effectivePermissionAllowed(document, ['file.write'], ['file.write'], {
      target: { serverId: 'server1' },
    })).toBe(false);
    expect(effectivePermissionAllowed(document, ['file.read'], ['file.read'], {
      target: { serverId: 'server2' },
    })).toBe(false);
  });

  it('uses the legacy array only while the effective document is pending', () => {
    expect(effectivePermissionAllowed(undefined, ['settings.read'], ['settings.read'], {
      legacyFallback: true,
      scope: 'panel',
    })).toBe(true);
    expect(effectivePermissionAllowed(undefined, ['settings.read'], ['settings.read'], {
      legacyFallback: false,
      scope: 'panel',
    })).toBe(false);
  });
});
