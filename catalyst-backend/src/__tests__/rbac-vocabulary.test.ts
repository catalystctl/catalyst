/**
 * Vocabulary tests: family classification, retired values, explicit read and
 * protected-class metadata, scoped-string parsing — and a drift guard that
 * reads the ACTUAL legacy catalogs from disk (permissions-catalog.ts,
 * permission-vocabulary.ts) and asserts every stored value is classified.
 *
 * Pure: no DB. The catalogs are read as text because importing
 * permissions-catalog.ts would pull in the Prisma client.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ALL_CANONICAL_PERMISSIONS,
  LEGACY_ADDITIVE_EXPANSIONS,
  NODE_PERMISSIONS,
  NO_EXPIRY_PERMISSIONS,
  OWNER_IMPLICIT_EXCLUSIONS,
  OWNER_IMPLICIT_PERMISSIONS,
  PANEL_PERMISSIONS,
  PROTECTED_ACCOUNT_PERMISSIONS,
  READ_PERMISSIONS,
  RETIRED_PERMISSIONS,
  SERVER_PERMISSIONS,
  classifyPermission,
  familyForScope,
  isProtectedAccountPermission,
  isProtectedClassPermission,
  isReadPermission,
  parseScopedPermission,
  permissionFamily,
} from '../lib/rbac/vocabulary.js';
import type { PermissionFamily } from '../lib/rbac/vocabulary.js';

const RETIRED_VALUES = RETIRED_PERMISSIONS.map((r) => r.value);

// ---------------------------------------------------------------------------
// Catalog extraction (drift guard)
// ---------------------------------------------------------------------------

function readSrc(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
}

function extractAll(source: string, regex: RegExp): string[] {
  return [...source.matchAll(regex)].map((m) => m[1]);
}

function block(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start === -1) throw new Error(`marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  if (end === -1) throw new Error(`end marker not found: ${endMarker}`);
  return source.slice(start, end);
}

const catalogSource = readSrc('../lib/permissions-catalog.ts');
const vocabularySource = readSrc('../lib/permission-vocabulary.ts');

/** Every `{ value: '...' }` entry of PERMISSION_CATEGORIES. */
const CATEGORY_VALUES = extractAll(catalogSource, /value:\s*'([^']+)'/g);

/** Every literal of ALL_SERVER_PERMISSIONS. */
const ALL_SERVER_VALUES = extractAll(
  block(catalogSource, 'export const ALL_SERVER_PERMISSIONS = [', '] as const'),
  /'([^']+)'/g,
);

/** LEGACY_ALIASES keys (legacy split values still stored in the wild). */
const LEGACY_ALIAS_KEYS = extractAll(
  block(vocabularySource, 'export const LEGACY_ALIASES', '};'),
  /^\s*'([^']+)':/gm,
);

/** PERMISSION_PRESETS permission values (permissions arrays only, not labels). */
const PRESET_VALUES = [
  ...block(vocabularySource, 'export const PERMISSION_PRESETS', 'as const').matchAll(
    /permissions:\s*\[([^\]]*)\]/g,
  ),
].flatMap((m) => extractAll(m[1], /'([^']+)'/g));

/** Independent expectation of the binding decisions, per stored value. */
function expectedFamily(value: string): PermissionFamily {
  if (value === '*') return 'panel';
  if (value === 'server.create' || value === 'node.create' || value === 'node.grant_access') {
    return 'panel';
  }
  if (value.startsWith('node.')) return 'node';
  if (
    value.startsWith('server.') ||
    value.startsWith('console.') ||
    value.startsWith('file.') ||
    value.startsWith('backup.') ||
    value.startsWith('database.') ||
    value.startsWith('alert.') ||
    value.startsWith('mods.') ||
    value.startsWith('plugins.')
  ) {
    return 'server';
  }
  return 'panel';
}

function expectedKind(value: string): 'canonical' | 'retired' {
  return RETIRED_VALUES.includes(value) ? 'retired' : 'canonical';
}

// ---------------------------------------------------------------------------

describe('vocabulary: family catalogs', () => {
  it('has disjoint family lists without duplicates', () => {
    const all = [...PANEL_PERMISSIONS, ...NODE_PERMISSIONS, ...SERVER_PERMISSIONS];
    expect(new Set(all).size).toBe(all.length);
    expect(ALL_CANONICAL_PERMISSIONS.length).toBe(all.length);
  });

  it('classifies every canonical value with its family', () => {
    for (const value of PANEL_PERMISSIONS) {
      expect(classifyPermission(value)).toMatchObject({ kind: 'canonical', family: 'panel' });
    }
    for (const value of NODE_PERMISSIONS) {
      expect(classifyPermission(value)).toMatchObject({ kind: 'canonical', family: 'node' });
    }
    for (const value of SERVER_PERMISSIONS) {
      expect(classifyPermission(value)).toMatchObject({ kind: 'canonical', family: 'server' });
    }
  });

  it('classifies * as canonical panel superuser', () => {
    expect(classifyPermission('*')).toMatchObject({ kind: 'canonical', family: 'panel' });
    expect(permissionFamily('*')).toBe('panel');
  });

  it('includes the new permissions with the binding families', () => {
    expect(permissionFamily('settings.read')).toBe('panel');
    expect(permissionFamily('settings.write')).toBe('panel');
    expect(permissionFamily('node.create_servers')).toBe('node');
    expect(permissionFamily('node.grant_access')).toBe('panel');
    expect(permissionFamily('server.share')).toBe('server');
    expect(permissionFamily('apikey.read_all')).toBe('panel');
    expect(permissionFamily('server.suspend')).toBe('server');
    // server.create is panel, never server family.
    expect(permissionFamily('server.create')).toBe('panel');
    expect(SERVER_PERMISSIONS).not.toContain('server.create');
  });

  it('treats the five legacy-only values as retired, nothing else', () => {
    expect([...RETIRED_VALUES].sort()).toEqual(
      ['admin.read', 'admin.write', 'apikey.manage', 'node.assign', 'node.server_manage'].sort(),
    );
    for (const value of RETIRED_VALUES) {
      expect(classifyPermission(value).kind).toBe('retired');
      expect(permissionFamily(value)).toBeNull();
    }
  });

  it('keeps former alias values canonical and independent', () => {
    // These used to imply other values via LEGACY_ALIASES; in new writes
    // they are exact and independent.
    for (const value of ['server.stop', 'server.update', 'server.suspend', 'server.transfer', 'server.create', 'node.update']) {
      expect(classifyPermission(value).kind).toBe('canonical');
    }
    expect(permissionFamily('server.stop')).toBe('server');
    expect(permissionFamily('node.update')).toBe('node');
  });

  it('classifies unknown strings as unknown', () => {
    expect(classifyPermission('plugin.foo').kind).toBe('unknown');
    expect(classifyPermission('').kind).toBe('unknown');
    expect(classifyPermission('server.read:dangling').kind).toBe('unknown'); // scoped form is not a bare value
    expect(permissionFamily('plugin.foo')).toBeNull();
  });
});

describe('vocabulary: every existing catalog value is classified', () => {
  it('extracts a non-empty catalog from disk', () => {
    expect(CATEGORY_VALUES.length).toBeGreaterThan(50);
    expect(ALL_SERVER_VALUES.length).toBeGreaterThan(30);
    expect(LEGACY_ALIAS_KEYS.length).toBeGreaterThan(5);
    expect(PRESET_VALUES.length).toBeGreaterThan(10);
  });

  it('classifies every PERMISSION_CATEGORIES value', () => {
    for (const value of CATEGORY_VALUES) {
      const classification = classifyPermission(value);
      expect(classification.kind, `catalog value ${value}`).toBe(expectedKind(value));
      if (classification.kind === 'canonical') {
        expect(classification.family, `family of ${value}`).toBe(expectedFamily(value));
      }
    }
  });

  it('classifies every ALL_SERVER_PERMISSIONS value as canonical server family', () => {
    for (const value of ALL_SERVER_VALUES) {
      expect(classifyPermission(value), `server catalog value ${value}`).toMatchObject({
        kind: 'canonical',
        family: 'server',
      });
    }
  });

  it('classifies every LEGACY_ALIASES key (retired or canonical, never unknown)', () => {
    for (const value of LEGACY_ALIAS_KEYS) {
      const classification = classifyPermission(value);
      expect(classification.kind, `alias key ${value}`).toBe(expectedKind(value));
      if (classification.kind === 'canonical') {
        expect(classification.family, `family of ${value}`).toBe(expectedFamily(value));
      }
    }
    // apikey.manage is the only retired alias key.
    expect(LEGACY_ALIAS_KEYS.filter((v) => classifyPermission(v).kind === 'retired')).toEqual(['apikey.manage']);
  });

  it('classifies every PERMISSION_PRESETS value', () => {
    for (const value of PRESET_VALUES) {
      const classification = classifyPermission(value);
      expect(classification.kind, `preset value ${value}`).toBe(expectedKind(value));
      if (classification.kind === 'canonical') {
        expect(classification.family, `family of ${value}`).toBe(expectedFamily(value));
      }
    }
  });

  it('expands legacy additive aliases only to same-family canonical values', () => {
    for (const [key, targets] of Object.entries(LEGACY_ADDITIVE_EXPANSIONS)) {
      expect(classifyPermission(key).kind, `alias source ${key}`).toBe('canonical');
      const sourceFamily = permissionFamily(key);
      for (const target of targets) {
        expect(classifyPermission(target).kind, `alias target ${target}`).toBe('canonical');
        expect(permissionFamily(target), `family of ${target}`).toBe(sourceFamily);
      }
    }
  });
});

describe('vocabulary: explicit read metadata', () => {
  it('marks the explicit read set, including non-.read reads', () => {
    for (const value of ['user.read', 'role.read', 'settings.read', 'apikey.read', 'apikey.read_all',
      'node.read', 'node.view_stats', 'server.read', 'console.read', 'file.read',
      'backup.read', 'backup.download', 'database.read', 'alert.read', 'diagnostics.download',
      'template.read', 'location.read']) {
      expect(isReadPermission(value), value).toBe(true);
      expect(READ_PERMISSIONS.has(value), value).toBe(true);
    }
  });

  it('does not mark writes or management values as reads', () => {
    for (const value of ['user.create', 'user.set_roles', 'role.update', 'settings.write',
      'server.start', 'server.delete', 'server.share', 'server.suspend', 'node.update',
      'node.create_servers', 'apikey.write', 'migration.manage', 'update.trigger', 'backup.pin',
      'file.write', 'console.write', '*']) {
      expect(isReadPermission(value), value).toBe(false);
    }
  });

  it('classifies read flags consistently with isReadPermission', () => {
    for (const value of ALL_CANONICAL_PERMISSIONS) {
      const classification = classifyPermission(value);
      if (classification.kind !== 'canonical') continue;
      expect(classification.read).toBe(READ_PERMISSIONS.has(value));
    }
  });
});

describe('vocabulary: protected-class metadata', () => {
  it('no-expiry class is exactly *, role.update, user.set_roles, settings.write', () => {
    expect([...NO_EXPIRY_PERMISSIONS].sort()).toEqual(
      ['*', 'role.update', 'settings.write', 'user.set_roles'].sort(),
    );
    for (const value of NO_EXPIRY_PERMISSIONS) {
      expect(isProtectedClassPermission(value)).toBe(true);
    }
    expect(isProtectedClassPermission('settings.read')).toBe(false);
    expect(isProtectedClassPermission('user.read')).toBe(false);
  });

  it('protected-account class does not treat settings.read as a side effect', () => {
    expect([...PROTECTED_ACCOUNT_PERMISSIONS].sort()).toEqual(
      ['*', 'role.update', 'settings.write', 'user.set_roles'].sort(),
    );
    expect(isProtectedAccountPermission('settings.read')).toBe(false);
    expect(isProtectedAccountPermission('settings.write')).toBe(true);
    expect(isProtectedAccountPermission('user.read')).toBe(false);
  });

  it('carries the flags on the classification', () => {
    expect(classifyPermission('role.update')).toMatchObject({ protectedClass: true, protectedAccount: true });
    expect(classifyPermission('settings.read')).toMatchObject({ protectedClass: false, protectedAccount: false });
    expect(classifyPermission('settings.write')).toMatchObject({ protectedClass: true, protectedAccount: true });
    expect(classifyPermission('user.read')).toMatchObject({ protectedClass: false, protectedAccount: false });
    expect(classifyPermission('*')).toMatchObject({ protectedClass: true, protectedAccount: true });
  });
});

describe('vocabulary: owner implicit set', () => {
  it('excludes exactly backup.pin, server.archive, server.suspend', () => {
    expect([...OWNER_IMPLICIT_EXCLUSIONS].sort()).toEqual(
      ['backup.pin', 'server.archive', 'server.suspend'].sort(),
    );
    expect(OWNER_IMPLICIT_PERMISSIONS.length).toBe(SERVER_PERMISSIONS.length - 3);
    for (const excluded of OWNER_IMPLICIT_EXCLUSIONS) {
      expect(OWNER_IMPLICIT_PERMISSIONS).not.toContain(excluded);
    }
  });

  it('owners always have server.share and the dangerous server.* values', () => {
    expect(OWNER_IMPLICIT_PERMISSIONS).toContain('server.share');
    expect(OWNER_IMPLICIT_PERMISSIONS).toContain('server.delete');
    expect(OWNER_IMPLICIT_PERMISSIONS).toContain('server.transfer');
    expect(OWNER_IMPLICIT_PERMISSIONS).toContain('server.migrate');
  });
});

describe('vocabulary: scoped strings and scope families', () => {
  it('parses scoped permission strings', () => {
    expect(parseScopedPermission('node.update:abc')).toEqual({ base: 'node.update', target: 'abc', malformed: false });
    expect(parseScopedPermission('node.update')).toEqual({ base: 'node.update', target: null, malformed: false });
    expect(parseScopedPermission('*')).toEqual({ base: '*', target: null, malformed: false });
  });

  it('flags malformed scoped strings', () => {
    expect(parseScopedPermission('node.update:').malformed).toBe(true);
    expect(parseScopedPermission(':abc').malformed).toBe(true);
    expect(parseScopedPermission(':').malformed).toBe(true);
  });

  it('maps storage scopes to families', () => {
    expect(familyForScope('panel')).toBe('panel');
    expect(familyForScope('node')).toBe('node');
    expect(familyForScope('node_servers')).toBe('server');
    expect(familyForScope('server')).toBe('server');
  });
});
