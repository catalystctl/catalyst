/**
 * GHSA-35wg-f6pg-pwwh — read-only panel administrators could retrieve configured
 * plugin secrets.
 *
 * `admin.read` is the delegated READ-ONLY tier. It must never receive reusable
 * credentials, so `GET /api/plugins/:name` and
 * `GET /api/plugins/:name/frontend-manifest` only project the fully merged
 * runtime config (loader rehydrates DB-stored values over the plugin.json
 * schema, so a password field holds the LIVE secret) for `admin.write` / `*`
 * callers. A read-only caller gets password fields replaced by a sentinel that
 * only says whether a secret is stored, never what it is.
 *
 * A masked value must also survive the save path: PUT /api/plugins/:name/config
 * treats the mask as "keep the stored value", so a read-only round-trip (or an
 * admin re-saving a masked field) cannot overwrite the stored secret.
 */
import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify from 'fastify';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pluginRoutes } from '../routes/plugins.js';

/** The panel's existing mask convention (see routes/servers/admin-ops.ts). */
const SECRET_MASK = '********';
const LIVE_SECRET = 'ghp_liveSecretValueDoNotLeak0123456789';

const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-config-redaction-'));

/** plugin.json config schema, snapshotted by the loader as context.originalConfig. */
function schema() {
  return {
    ghToken: { type: 'password', default: '', description: 'GitHub token', label: 'Token' },
    region: { type: 'string', default: 'us-east', description: 'API region' },
    retries: { type: 'number', default: 3 },
  };
}

interface PluginFixture {
  status: string;
  routes: unknown[];
  tasks: Map<string, unknown>;
  wsHandlers: Map<string, unknown>;
  loadedAt: string;
  enabledAt: string;
  manifest: Record<string, unknown> & { name: string; config: Record<string, unknown> };
  context: {
    originalConfig: Record<string, unknown> | undefined;
    setConfig: (key: string, value: unknown) => Promise<void>;
  };
}

function entry(name: string, runtimeConfig: Record<string, unknown>): PluginFixture {
  return {
    status: 'enabled',
    routes: [],
    tasks: new Map(),
    wsHandlers: new Map(),
    loadedAt: new Date().toISOString(),
    enabledAt: new Date().toISOString(),
    manifest: {
      name,
      version: '1.0.0',
      displayName: name,
      description: 'Redaction fixture',
      author: 'Tests',
      catalystVersion: '>=1.0.0',
      permissions: [],
      frontend: { entry: 'frontend/index.ts' },
      // Rehydrated runtime values — ghToken holds the live secret, not a schema.
      config: runtimeConfig,
    },
    context: {
      originalConfig: schema(),
      setConfig: async () => {},
    },
  };
}

/** A plugin whose password field holds a live secret. */
const withSecret = entry('secret-plugin', {
  ghToken: LIVE_SECRET,
  region: 'eu-west',
  retries: 5,
});

/** A plugin that declares a password field but has stored no value for it. */
const withoutSecret = entry('unset-plugin', {
  region: 'eu-west',
  retries: 3,
});

const registryEntries = [withSecret, withoutSecret];

/** Values the PUT route persisted through context.setConfig(), per plugin. */
const written: Record<string, Record<string, unknown>> = {
  'secret-plugin': { ghToken: LIVE_SECRET, region: 'eu-west', retries: 5 },
  'unset-plugin': { region: 'eu-west', retries: 3 },
};

const pluginLoader = {
  getPluginsDir: () => pluginsDir,
  discoverSingle: async () => {},
  getRegistry: () => ({
    getAll: () => registryEntries,
    get: (name: string) => registryEntries.find((p) => p.manifest.name === name) ?? null,
    getExposedApiNames: () => [],
  }),
};

const prisma = {
  plugin: {
    findMany: async () => [],
    findUnique: async () => null,
  },
  pluginActionAudit: { create: async () => ({}) },
};

let currentUser: { id: string; permissions: string[] } = { id: 'u1', permissions: [] };
let app: any;

async function buildApp() {
  const instance = Fastify({ logger: false });
  instance.decorate('authenticate', async (request: any) => {
    request.user = currentUser;
  });
  await pluginRoutes(instance as any, pluginLoader as any, prisma as any);
  await instance.ready();
  return instance;
}

beforeAll(async () => {
  for (const name of ['secret-plugin', 'unset-plugin']) {
    fs.mkdirSync(path.join(pluginsDir, name, 'frontend'), { recursive: true });
  }
  app = await buildApp();
});

afterAll(async () => {
  await app?.close();
  fs.rmSync(pluginsDir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const e of registryEntries) {
    const name = e.manifest.name;
    written[name] = { ...(e.manifest.config as Record<string, unknown>) };
    e.context.setConfig = async (key: string, value: unknown) => {
      written[name][key] = value;
    };
  }
});

const asReadOnly = () => {
  currentUser = { id: 'ro-admin', permissions: ['admin.read'] };
};
const asWriter = () => {
  currentUser = { id: 'rw-admin', permissions: ['admin.write'] };
};
const asSuperAdmin = () => {
  currentUser = { id: 'root', permissions: ['*'] };
};
const asPlainUser = () => {
  currentUser = { id: 'user', permissions: ['server.read'] };
};

describe('GET /api/plugins/:name — config projection by tier', () => {
  it('never returns the stored secret to a read-only (admin.read) caller', async () => {
    asReadOnly();
    const res = await app.inject({ method: 'GET', url: '/api/plugins/secret-plugin' });

    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(LIVE_SECRET);
    const { config } = res.json().data;
    // Password field: replaced by the mask sentinel, never the value.
    expect(config.ghToken).toBe(SECRET_MASK);
    // Non-secret fields still round-trip so the settings form works.
    expect(config.region).toBe('eu-west');
    expect(config.retries).toBe(5);
  });

  it('tells a read-only caller whether a secret is configured or not set', async () => {
    asReadOnly();

    const configured = await app.inject({ method: 'GET', url: '/api/plugins/secret-plugin' });
    expect(configured.json().data.config.ghToken).toBe(SECRET_MASK);

    const unset = await app.inject({ method: 'GET', url: '/api/plugins/unset-plugin' });
    expect(unset.statusCode).toBe(200);
    // Declared password field with no stored value: reported as "not set".
    expect(unset.json().data.config.ghToken).toBeNull();
    expect(unset.json().data.config.region).toBe('eu-west');
  });

  it('gives admin.read the config schema (field metadata is not secret material)', async () => {
    asReadOnly();
    const res = await app.inject({ method: 'GET', url: '/api/plugins/secret-plugin' });

    const { configSchema } = res.json().data;
    expect(configSchema).toBeDefined();
    expect(configSchema.ghToken).toMatchObject({ type: 'password' });
    expect(configSchema.region).toMatchObject({ type: 'string' });
    // The schema declares the field, it does not carry the stored value.
    expect(JSON.stringify(configSchema)).not.toContain(LIVE_SECRET);
  });

  it('still gives admin.write the full plaintext config and schema', async () => {
    asWriter();
    const res = await app.inject({ method: 'GET', url: '/api/plugins/secret-plugin' });

    expect(res.statusCode).toBe(200);
    const { config, configSchema } = res.json().data;
    expect(config.ghToken).toBe(LIVE_SECRET);
    expect(config).toEqual({ ghToken: LIVE_SECRET, region: 'eu-west', retries: 5 });
    expect(configSchema).toEqual(schema());
  });

  it('still gives * (super admin) the full plaintext config', async () => {
    asSuperAdmin();
    const res = await app.inject({ method: 'GET', url: '/api/plugins/secret-plugin' });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.config.ghToken).toBe(LIVE_SECRET);
  });

  it('refuses a caller below admin.read and discloses nothing', async () => {
    asPlainUser();
    const res = await app.inject({ method: 'GET', url: '/api/plugins/secret-plugin' });

    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain(LIVE_SECRET);
    expect(res.json().data).toBeUndefined();
  });
});

describe('GET /api/plugins/:name/frontend-manifest — same projection', () => {
  it('masks the secret for admin.read and reports it as configured', async () => {
    asReadOnly();
    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/secret-plugin/frontend-manifest',
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(LIVE_SECRET);
    expect(res.json().data.config.ghToken).toBe(SECRET_MASK);
    expect(res.json().data.config.region).toBe('eu-west');
  });

  it('reports "not set" for a declared but unset secret', async () => {
    asReadOnly();
    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/unset-plugin/frontend-manifest',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.config.ghToken).toBeNull();
  });

  it('gives admin.write the plaintext config', async () => {
    asWriter();
    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/secret-plugin/frontend-manifest',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.config.ghToken).toBe(LIVE_SECRET);
  });

  it('refuses a caller below admin.read', async () => {
    asPlainUser();
    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/secret-plugin/frontend-manifest',
    });

    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain(LIVE_SECRET);
  });
});

describe('PUT /api/plugins/:name/config — write-only secrets', () => {
  it('treats the mask as "keep the stored value" instead of overwriting the secret', async () => {
    asWriter();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/plugins/secret-plugin/config',
      payload: { config: { ghToken: SECRET_MASK, region: 'ap-south' } },
    });

    expect(res.statusCode).toBe(200);
    // Untouched secret survives, the edited non-secret field is saved.
    expect(written['secret-plugin'].ghToken).toBe(LIVE_SECRET);
    expect(written['secret-plugin'].region).toBe('ap-south');
  });

  it('does not clobber a stored secret when a read-only config is saved back verbatim', async () => {
    asReadOnly();
    const read = await app.inject({ method: 'GET', url: '/api/plugins/secret-plugin' });
    expect(read.body).not.toContain(LIVE_SECRET);

    asWriter();
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/plugins/secret-plugin/config',
      payload: { config: read.json().data.config },
    });

    expect(saved.statusCode).toBe(200);
    expect(written['secret-plugin'].ghToken).toBe(LIVE_SECRET);
  });

  it('still stores a real replacement value', async () => {
    asWriter();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/plugins/secret-plugin/config',
      payload: { config: { ghToken: 'ghp_rotatedTokenValue' } },
    });

    expect(res.statusCode).toBe(200);
    expect(written['secret-plugin'].ghToken).toBe('ghp_rotatedTokenValue');
  });

  it('keeps the mask rule confined to password-typed fields', async () => {
    asWriter();
    await app.inject({
      method: 'PUT',
      url: '/api/plugins/secret-plugin/config',
      // A non-password field legitimately holding the mask literal.
      payload: { config: { region: SECRET_MASK } },
    });

    expect(written['secret-plugin'].region).toBe(SECRET_MASK);
    expect(written['secret-plugin'].ghToken).toBe(LIVE_SECRET);
  });

  it('rejects a read-only caller (the save itself is admin.write)', async () => {
    asReadOnly();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/plugins/secret-plugin/config',
      payload: { config: { ghToken: 'ghp_attacker' } },
    });

    expect(res.statusCode).toBe(403);
    expect(written['secret-plugin'].ghToken).toBe(LIVE_SECRET);
  });
});
