/**
 * Pure tests for the API-key editor principal fallback (ruling C10).
 *
 * Production authentication attaches request.user.rbacPrincipal; the fallback
 * exists for legacy callers and test harnesses that inject a flat permission
 * array. These tests pin that the fallback never adds authority beyond the
 * flat array, compiles ownership against the real user id, and intersects the
 * key ceiling when an apiKeyId is present.
 *
 * Zero database.
 */
import { describe, expect, it } from 'vitest';
import {
  apiKeyEditorPrincipal,
  compileFlatLegacyPermissions,
} from '../lib/api-key-rbac.js';
import { canPanel, canServer } from '../lib/rbac/check.js';
import { compilePrincipal } from '../lib/rbac/compile.js';
import type { Principal, ServerTarget } from '../lib/rbac/types.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const TARGET: ServerTarget = { id: 'srv1', nodeId: 'node1', ownerId: 'owner1' };

describe('compileFlatLegacyPermissions', () => {
  it('compiles panel, node and server families into their scopes', () => {
    const compiled = compileFlatLegacyPermissions('user1', ['apikey.write', 'node.read', 'server.read'], NOW);
    expect(compiled.panel.has('apikey.write')).toBe(true);
    expect(compiled.nodeAll.has('node.read')).toBe(true);
    expect(compiled.serversAll.has('server.read')).toBe(true);
    expect(compiled.superuser).toBe(false);
  });

  it('compiles * into the superuser bit', () => {
    const compiled = compileFlatLegacyPermissions('user1', ['*'], NOW);
    expect(compiled.superuser).toBe(true);
  });

  it('expands legacy admin.write like the adapter does', () => {
    const compiled = compileFlatLegacyPermissions('user1', ['admin.write'], NOW);
    expect(compiled.panel.has('apikey.write')).toBe(true);
    expect(compiled.panel.has('user.update')).toBe(true);
    expect(compiled.nodeAll.size).toBeGreaterThan(0);
    expect(compiled.serversAll.has('server.delete')).toBe(true);
    expect(compiled.superuser).toBe(false);
  });

  it('evaluates ownership against the real user id', () => {
    const owner = compileFlatLegacyPermissions('owner1', [], NOW);
    const principal: Principal = { user: owner, key: null };
    // The owner implicit set covers file.read on the owned server…
    expect(canServer(principal, 'file.read', TARGET)).toBe(true);
    // …but not on someone else's server.
    expect(canServer(principal, 'file.read', { ...TARGET, ownerId: 'someone-else' })).toBe(false);
    // A different user gets nothing from an empty flat array.
    const other = compileFlatLegacyPermissions('user2', [], NOW);
    expect(canServer({ user: other, key: null }, 'file.read', TARGET)).toBe(false);
  });
});

describe('apiKeyEditorPrincipal', () => {
  it('passes an attached rbacPrincipal through untouched', () => {
    const attached: Principal = {
      user: compilePrincipal({ userId: 'user1', now: NOW, roles: [] }),
      key: null,
    };
    expect(apiKeyEditorPrincipal({ userId: 'user1', rbacPrincipal: attached }, NOW)).toBe(attached);
  });

  it('builds a session principal (key null) from the flat array when no apiKeyId is present', () => {
    const principal = apiKeyEditorPrincipal(
      { userId: 'user1', permissions: ['apikey.write', 'server.read'] },
      NOW,
    );
    expect(principal.key).toBeNull();
    expect(canPanel(principal, 'apikey.write')).toBe(true);
    expect(canServer(principal, 'server.read', TARGET)).toBe(true);
    expect(canPanel(principal, 'user.read')).toBe(false);
  });

  it('never adds authority beyond the flat array', () => {
    const principal = apiKeyEditorPrincipal(
      { userId: 'user1', permissions: ['server.read'] },
      NOW,
    );
    expect(canPanel(principal, 'apikey.write')).toBe(false);
    expect(canPanel(principal, '*')).toBe(false);
    expect(canServer(principal, 'server.delete', TARGET)).toBe(false);
  });

  it('intersects the key ceiling when an apiKeyId is present without a principal', () => {
    const principal = apiKeyEditorPrincipal(
      { userId: 'user1', apiKeyId: 'key1', permissions: ['apikey.write'] },
      NOW,
    );
    expect(principal.key).not.toBeNull();
    expect(principal.key?.allPermissions).toBe(false);
    // Both sides compile from the same flat array: the intersection equals it.
    expect(canPanel(principal, 'apikey.write')).toBe(true);
    expect(canPanel(principal, 'user.read')).toBe(false);
    expect(canPanel(principal, '*')).toBe(false);
  });

  it('treats a non-array permissions value as empty (fail closed)', () => {
    const principal = apiKeyEditorPrincipal(
      { userId: 'user1', permissions: 'apikey.write' as unknown as string[] },
      NOW,
    );
    expect(canPanel(principal, 'apikey.write')).toBe(false);
  });
});
