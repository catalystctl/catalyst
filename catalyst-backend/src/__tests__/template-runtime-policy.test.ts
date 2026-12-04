/**
 * New templates record an explicit runtime profile (issue #433).
 *
 * `RuntimePolicy::from_template` starts from `RuntimePolicy::legacy()`, so a
 * template created without `features.runtime` silently inherits the JVM, EULA,
 * SteamCMD and Steam-compatibility behaviour meant for older templates. The
 * create route now stores that profile explicitly; every other write path — the
 * update route, the egg importers and rows that already exist — is untouched.
 *
 * `tests/shared/runtime-policy-legacy-defaults.json` is the shared contract:
 * the backend writes it, and the agent and panel tests read the same file.
 */
import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { templateRoutes } from '../routes/templates.js';
import {
  legacyRuntimePolicyDefaults,
  withExplicitRuntimePolicy,
} from '../lib/runtime-policy-defaults.js';

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../tests/shared/runtime-policy-legacy-defaults.json', import.meta.url),
    'utf8',
  ),
) as { features: { runtime: Record<string, unknown> } };

const LEGACY_RUNTIME = FIXTURE.features.runtime;

const createdTemplateNames = new Set<string>();

function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = {
      userId: 'runtime-policy-test-user',
      email: 'runtime-policy@example.com',
      username: 'runtime-policy',
      permissions: ['template.read', 'template.create', 'template.update', 'template.delete'],
    };
  });
  app.decorate('wsGateway', { pushToAdminSubscribers: () => {} } as any);
  return app;
}

function templatePayload(name: string, overrides: Record<string, unknown> = {}) {
  return {
    name,
    author: 'Runtime policy test',
    version: '1.0.0',
    image: 'alpine:latest',
    startup: 'echo hello',
    stopCommand: 'stop',
    sendSignalTo: 'SIGTERM',
    variables: [],
    supportedPorts: [25565],
    allocatedMemoryMb: 1024,
    allocatedCpuCores: 1,
    ...overrides,
  };
}

describe('withExplicitRuntimePolicy', () => {
  it('matches the shared fixture the agent and panel tests read', () => {
    expect(legacyRuntimePolicyDefaults()).toEqual(LEGACY_RUNTIME);
  });

  it('records the profile when the caller declares no runtime', () => {
    for (const features of [undefined, null, {}, { runtime: undefined }, { runtime: null }, { runtime: {} }]) {
      expect(withExplicitRuntimePolicy(features).runtime).toEqual(LEGACY_RUNTIME);
    }
  });

  it('keeps every other feature and returns a fresh object', () => {
    const features = { iconUrl: 'https://example.com/i.png', fileEditor: { enabled: false } };
    const result = withExplicitRuntimePolicy(features);
    expect(result.iconUrl).toBe('https://example.com/i.png');
    expect(result.fileEditor).toEqual({ enabled: false });
    expect(result).not.toBe(features);
    // Two calls must not share the stored policy object.
    expect(withExplicitRuntimePolicy({}).runtime).not.toBe(withExplicitRuntimePolicy({}).runtime);
  });

  it('leaves a declared runtime policy untouched', () => {
    const declared = { directories: ['world'], eula: { enabled: false } };
    expect(withExplicitRuntimePolicy({ runtime: declared }).runtime).toBe(declared);
    // A single declared field is still a decision: the rest stays implicit.
    expect(withExplicitRuntimePolicy({ runtime: { eula: false } }).runtime).toEqual({ eula: false });
    // Malformed values are stored verbatim rather than silently replaced.
    expect(withExplicitRuntimePolicy({ runtime: 'nope' }).runtime).toBe('nope');
  });

  it('treats a non-object features value as absent', () => {
    expect(withExplicitRuntimePolicy('oops')).toEqual({ runtime: LEGACY_RUNTIME });
    expect(withExplicitRuntimePolicy([])).toEqual({ runtime: LEGACY_RUNTIME });
  });
});

describe('POST /api/templates runtime policy', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildApp();
    await app.register(templateRoutes, { prefix: '/api/templates' });
  });

  afterAll(async () => {
    if (createdTemplateNames.size > 0) {
      await prisma.serverTemplate.deleteMany({
        where: { name: { in: [...createdTemplateNames] } },
      });
    }
    await app.close();
  });

  it('stores the explicit legacy-equivalent profile when none is declared', async () => {
    const name = `runtime-default-${nanoid(8)}`;
    createdTemplateNames.add(name);

    const created = await app.inject({
      method: 'POST',
      url: '/api/templates',
      payload: templatePayload(name, { features: { iconUrl: 'https://example.com/i.png' } }),
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as any;
    expect(body.data.features.runtime).toEqual(LEGACY_RUNTIME);
    expect(body.data.features.iconUrl).toBe('https://example.com/i.png');

    const stored = await prisma.serverTemplate.findUnique({
      where: { id: body.data.id },
      select: { features: true },
    });
    expect((stored?.features as any).runtime).toEqual(LEGACY_RUNTIME);
  });

  it('stores the profile when the caller omits features entirely', async () => {
    const name = `runtime-omitted-${nanoid(8)}`;
    createdTemplateNames.add(name);

    const created = await app.inject({
      method: 'POST',
      url: '/api/templates',
      payload: templatePayload(name),
    });
    expect(created.statusCode).toBe(201);
    expect((created.json() as any).data.features.runtime).toEqual(LEGACY_RUNTIME);
  });

  it('keeps a declared runtime policy exactly as sent', async () => {
    const name = `runtime-declared-${nanoid(8)}`;
    createdTemplateNames.add(name);
    const declared = {
      directories: ['world'],
      javaMemory: { enabled: false, xmsMb: 512 },
      eula: { enabled: false },
      steamcmd: { retryOnSelfUpdate: false },
      steamCompat: { implicitDefaults: false },
    };

    const created = await app.inject({
      method: 'POST',
      url: '/api/templates',
      payload: templatePayload(name, { features: { runtime: declared } }),
    });
    expect(created.statusCode).toBe(201);
    expect((created.json() as any).data.features.runtime).toEqual(declared);
  });

  it('does not add a runtime policy on update', async () => {
    const name = `runtime-update-${nanoid(8)}`;
    createdTemplateNames.add(name);

    // An older row that predates the explicit profile.
    const legacyRow = await prisma.serverTemplate.create({
      data: {
        name,
        author: 'Legacy',
        version: '1.0.0',
        image: 'alpine:latest',
        startup: 'echo hello',
        stopCommand: 'stop',
        supportedPorts: [25565],
        variables: [],
        allocatedMemoryMb: 1024,
        allocatedCpuCores: 1,
        features: { configFile: 'server.properties' },
      },
    });

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/templates/${legacyRow.id}`,
      payload: { description: 'still legacy' },
    });
    expect(updated.statusCode).toBe(200);
    const features = (updated.json() as any).data.features;
    expect(features.runtime).toBeUndefined();
    expect(features.configFile).toBe('server.properties');

    // An update that replaces features wholesale keeps the caller's decision.
    const replaced = await app.inject({
      method: 'PUT',
      url: `/api/templates/${legacyRow.id}`,
      payload: { features: { configFile: 'server.properties' } },
    });
    expect(replaced.statusCode).toBe(200);
    expect((replaced.json() as any).data.features.runtime).toBeUndefined();
  });
});
