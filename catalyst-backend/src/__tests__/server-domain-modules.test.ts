/**
 * Parity + dependency-direction guards for the install/clone domain modules.
 *
 * `services/server-install.ts` and `services/server-clone.ts` used to import
 * their shared operations from `routes/servers/_helpers.ts`, an HTTP module
 * that also owns authorization, persistence and mail. The runtime, port and
 * lifecycle operations now live in dependency-light modules under `lib/`.
 *
 * These tests pin two things:
 * - the route module and the services still share one implementation (parity),
 *   so moving the code cannot change behaviour;
 * - services never import the route layer again (source scan), which is the
 *   regression the extraction exists to prevent.
 */

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as helpers from '../routes/servers/_helpers.js';
import * as lifecycle from '../lib/server-lifecycle.js';
import * as ports from '../lib/server-ports.js';
import * as runtime from '../lib/template-runtime.js';
import { injectPterodactylCompatibilityVars } from '../utils/pterodactyl-env.js';
import { allocateIpForServer, normalizeHostIp, shouldUseIpam } from '../utils/ipam.js';
import {
  DatabaseProvisioningError,
  dropDatabase,
  provisionDatabase,
} from '../services/mysql.js';
import { ServerState } from '../shared-types.js';

const srcRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      sourceFiles(full, acc);
    } else if (entry.endsWith('.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

// ── Parity: routes and services share the same implementation ──────────────

describe('route helper parity', () => {
  it('re-exports the runtime helpers from lib/template-runtime', () => {
    expect(helpers.MAX_PORT).toBe(runtime.MAX_PORT);
    expect(helpers.parsePortValue).toBe(runtime.parsePortValue);
    expect(helpers.parseStoredPortBindings).toBe(runtime.parseStoredPortBindings);
    expect(helpers.patchTemplateForRuntime).toBe(runtime.patchTemplateForRuntime);
    expect(helpers.resolveTemplateImage).toBe(runtime.resolveTemplateImage);
    expect(helpers.syncPortEnvironmentVariables).toBe(runtime.syncPortEnvironmentVariables);
    expect(helpers.injectPterodactylCompatibilityVars).toBe(injectPterodactylCompatibilityVars);
  });

  it('re-exports the port helpers from lib/server-ports', () => {
    expect(helpers.WILDCARD_HOST).toBe(ports.WILDCARD_HOST);
    expect(helpers.collectUsedHostPortsByIp).toBe(ports.collectUsedHostPortsByIp);
    expect(helpers.findPortConflict).toBe(ports.findPortConflict);
    expect(helpers.findAvailableHostPort).toBe(ports.findAvailableHostPort);
  });

  it('re-exports the lifecycle helpers from lib/server-lifecycle', () => {
    expect(helpers.DEFAULT_PERMISSION_PRESETS).toBe(lifecycle.DEFAULT_PERMISSION_PRESETS);
    expect(helpers.OWNER_SERVER_PERMISSIONS).toBe(lifecycle.OWNER_SERVER_PERMISSIONS);
    expect(helpers.generateSafeIdentifier).toBe(lifecycle.generateSafeIdentifier);
    expect(helpers.isValidDatabaseIdentifier).toBe(lifecycle.isValidDatabaseIdentifier);
    expect(helpers.validateVariableRule).toBe(lifecycle.validateVariableRule);
  });

  it('still exposes the existing domain modules the clone service uses', () => {
    expect(helpers.allocateIpForServer).toBe(allocateIpForServer);
    expect(helpers.normalizeHostIp).toBe(normalizeHostIp);
    expect(helpers.shouldUseIpam).toBe(shouldUseIpam);
    expect(helpers.DatabaseProvisioningError).toBe(DatabaseProvisioningError);
    expect(helpers.dropDatabase).toBe(dropDatabase);
    expect(helpers.provisionDatabase).toBe(provisionDatabase);
    expect(helpers.ServerState).toBe(ServerState);
  });
});

// ── Port behaviour (moved verbatim out of the route module) ────────────────

describe('server port domain', () => {
  const server = (overrides: Record<string, unknown> = {}) => ({
    id: 'srv',
    primaryPort: 25565 as number | null,
    primaryIp: null as string | null,
    portBindings: null as unknown,
    networkMode: 'bridge' as string | null,
    ...overrides,
  });

  it('collects bound host ports by explicit IP and falls back to the primary port', () => {
    const usage = ports.collectUsedHostPortsByIp([
      server({ id: 'a', primaryIp: '10.0.0.2', portBindings: { 25565: 25565, 25566: 25567 } }),
      server({ id: 'b', primaryIp: '10.0.0.3', primaryPort: 27015 }),
    ]);

    expect([...usage.get('10.0.0.2')!].sort()).toEqual([25565, 25567]);
    expect([...usage.get('10.0.0.3')!]).toEqual([27015]);
    expect(ports.findPortConflict(usage, '10.0.0.2', [25567])).toBe(25567);
    expect(ports.findPortConflict(usage, '10.0.0.2', [25568])).toBeNull();
  });

  it('merges shared-network ports into the wildcard bucket', () => {
    const usage = ports.collectUsedHostPortsByIp([
      server({ id: 'a', networkMode: 'bridge', primaryPort: 25565 }),
    ]);

    expect([...usage.get(ports.WILDCARD_HOST)!]).toEqual([25565]);
    expect(ports.findPortConflict(usage, null, [25565])).toBe(25565);
  });

  it('skips host-network and IPAM servers unless the caller opts in', () => {
    const rows = [
      server({ id: 'host', networkMode: 'host', primaryPort: 27015 }),
      server({ id: 'ipam', networkMode: 'macvlan', primaryPort: 28000 }),
    ];

    expect(ports.collectUsedHostPortsByIp(rows).size).toBe(1); // wildcard only
    const withHost = ports.collectUsedHostPortsByIp(rows, undefined, { includeHost: true });
    expect(withHost.get(ports.WILDCARD_HOST)?.has(27015)).toBe(true);
    expect(withHost.get(ports.WILDCARD_HOST)?.has(28000)).toBe(false);
  });

  it('honours excludeId', () => {
    const rows = [
      server({ id: 'a', primaryPort: 25565 }),
      server({ id: 'b', primaryPort: 25566 }),
    ];
    const usage = ports.collectUsedHostPortsByIp(rows, 'a');
    expect(usage.get(ports.WILDCARD_HOST)?.has(25565)).toBe(false);
    expect(usage.get(ports.WILDCARD_HOST)?.has(25566)).toBe(true);
  });

  it('finds the next free port and wraps back to 1024', () => {
    const usage = new Map<string, Set<number>>([
      [ports.WILDCARD_HOST, new Set([25565, 25566])],
    ]);

    expect(ports.findAvailableHostPort(usage, null, 25565)).toBe(25567);
    expect(ports.findAvailableHostPort(usage, null, 25566)).toBe(25567);
    expect(ports.findAvailableHostPort(new Map(), null, 25565)).toBe(25565);

    const top = new Map<string, Set<number>>([[ports.WILDCARD_HOST, new Set([65535])]]);
    expect(ports.findAvailableHostPort(top, null, 65535)).toBe(1024);
  });

  it('throws when no port is available', () => {
    const usage = new Map<string, Set<number>>([[ports.WILDCARD_HOST, new Set([1024])]]);
    expect(() => ports.findAvailableHostPort(usage, null, 1024, 1024)).toThrow(
      'No available host port found on this node',
    );
  });

  it('resolves the host-side primary port through the stored bindings', () => {
    // Response-shaping helper; it stays in the route layer.
    expect(helpers.resolvePrimaryHostPort({ primaryPort: 25565, portBindings: { 25565: 25600 } })).toBe(25600);
    expect(helpers.resolvePrimaryHostPort({ primaryPort: 25565, portBindings: {} })).toBe(25565);
    expect(helpers.resolvePrimaryHostPort({ primaryPort: null, portBindings: {} })).toBeNull();
  });

  it('produces the same results through the route re-export', () => {
    const rows = [
      server({ id: 'a', primaryIp: '10.0.0.2', portBindings: { 25565: 25565 } }),
      server({ id: 'b', primaryPort: 25566 }),
    ];
    expect(helpers.collectUsedHostPortsByIp(rows)).toEqual(ports.collectUsedHostPortsByIp(rows));
    expect(helpers.findPortConflict(ports.collectUsedHostPortsByIp(rows), null, [25566])).toBe(
      ports.findPortConflict(ports.collectUsedHostPortsByIp(rows), null, [25566]),
    );
  });
});

// ── Lifecycle behaviour (moved verbatim out of the route module) ───────────

describe('server lifecycle domain', () => {
  it('grants the full preset to the owner', () => {
    expect(lifecycle.OWNER_SERVER_PERMISSIONS).toEqual(lifecycle.DEFAULT_PERMISSION_PRESETS.full);
    expect(lifecycle.OWNER_SERVER_PERMISSIONS).toContain('server.clone');
    expect(lifecycle.OWNER_SERVER_PERMISSIONS).toContain('server.delete');
    expect(lifecycle.OWNER_SERVER_PERMISSIONS).toContain('database.create');
  });

  it('generates unbiased identifiers with the requested prefix and length', () => {
    for (const length of [1, 8, 12, 24, 64]) {
      const id = lifecycle.generateSafeIdentifier('srv_', length);
      expect(id).toMatch(new RegExp(`^srv_[a-z0-9]{${length}}$`));
    }
    expect(lifecycle.generateSafeIdentifier('srv_', 12)).not.toBe(
      lifecycle.generateSafeIdentifier('srv_', 12),
    );
  });

  it('validates and normalizes database identifiers', () => {
    expect(lifecycle.isValidDatabaseIdentifier('srv_abc')).toBe(true);
    expect(lifecycle.isValidDatabaseIdentifier('a_b')).toBe(true);
    expect(lifecycle.isValidDatabaseIdentifier('ab')).toBe(false);
    expect(lifecycle.isValidDatabaseIdentifier('Srv_abc')).toBe(false);
    expect(lifecycle.isValidDatabaseIdentifier('1srv')).toBe(false);
    expect(lifecycle.isValidDatabaseIdentifier(`a${'b'.repeat(32)}`)).toBe(false);

    expect(helpers.toDatabaseIdentifier('My Server!')).toBe('my_server');
    expect(helpers.toDatabaseIdentifier('  --Hello--  ')).toBe('hello');
    expect(helpers.toDatabaseIdentifier('a'.repeat(150))).toHaveLength(100);
  });

  it('evaluates template variable rules with Laravel semantics', () => {
    expect(lifecycle.validateVariableRule('5', 'between:1,10', ['between:1,10', 'numeric'])).toBeNull();
    expect(lifecycle.validateVariableRule('11', 'between:1,10', ['between:1,10', 'numeric'])).toBe(
      'Must be between 1 and 10',
    );
    expect(lifecycle.validateVariableRule('abcde', 'between:2,4')).toBe(
      'Must be between 2 and 4 characters',
    );
    expect(lifecycle.validateVariableRule('abc', 'between:nope')).toBeNull();

    expect(lifecycle.validateVariableRule('abc', 'in:abc,def')).toBeNull();
    expect(lifecycle.validateVariableRule('xyz', 'in:abc,def')).toBe('Must be one of: abc, def');

    expect(lifecycle.validateVariableRule('aaa', 'regex:/^a+$/')).toBeNull();
    expect(lifecycle.validateVariableRule('abc', 'regex:/^z+$/')).toBe('Invalid format');
    expect(lifecycle.validateVariableRule('abc', 'regex:(a+)+')).toBe('Invalid rule configuration');
    expect(lifecycle.validateVariableRule('x'.repeat(4097), 'regex:.*')).toBe('Invalid format');
    expect(lifecycle.validateVariableRule('abc', 'unknown:rule')).toBeNull();
  });

  it('produces the same results through the route re-export', () => {
    expect(helpers.generateSafeIdentifier('srv_', 12)).toMatch(/^srv_[a-z0-9]{12}$/);
    expect(helpers.validateVariableRule('abc', 'in:abc,def')).toBe(
      lifecycle.validateVariableRule('abc', 'in:abc,def'),
    );
    expect(helpers.isValidDatabaseIdentifier('srv_abc')).toBe(
      lifecycle.isValidDatabaseIdentifier('srv_abc'),
    );
  });
});

// ── Dependency direction: services must not reach into routes ──────────────

describe('service dependency direction', () => {
  it('has no service importing the HTTP route layer', () => {
    const offenders = sourceFiles(join(srcRoot, 'services'))
      .map((file) => relative(srcRoot, file))
      .filter((file) => {
        const source = readFileSync(join(srcRoot, file), 'utf8');
        return /(?:from\s*|import\s*\(\s*)['"][^'"]*\/routes\//.test(source);
      });

    expect(offenders).toEqual([]);
  });

  it('points the install and clone services at the domain modules', () => {
    const install = readFileSync(join(srcRoot, 'services/server-install.ts'), 'utf8');
    const clone = ['server-clone-types.ts', 'server-clone-preflight.ts', 'server-clone-plan.ts', 'server-clone-persist.ts', 'server-clone.ts']
      .map((file) => readFileSync(join(srcRoot, 'services', file), 'utf8'))
      .join('\n');

    for (const source of [install, clone]) {
      expect(source).not.toMatch(/routes\/servers\/_helpers/);
    }
    expect(install).toMatch(/from '\.\.\/lib\/template-runtime\.js'/);
    expect(install).toMatch(/from '\.\.\/utils\/pterodactyl-env\.js'/);
    expect(clone).toMatch(/from '\.\.\/lib\/server-lifecycle\.js'/);
    expect(clone).toMatch(/from '\.\.\/lib\/server-ports\.js'/);
    expect(clone).toMatch(/from '\.\.\/lib\/template-runtime\.js'/);
  });

  it('keeps the extracted modules free of HTTP and persistence imports', () => {
    for (const file of ['lib/server-ports.ts', 'lib/server-lifecycle.ts']) {
      const source = readFileSync(join(srcRoot, file), 'utf8');
      expect(source, `${file} must stay dependency-light`).not.toMatch(
        /from\s+['"][^'"]*(fastify|\/routes\/|services\/mailer|db\.(js|ts))['"]?/,
      );
    }
  });
});