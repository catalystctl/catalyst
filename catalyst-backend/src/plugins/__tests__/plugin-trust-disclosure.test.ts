/**
 * Execution-trust disclosure at enable time (#378).
 *
 * The loader imports enabled backend JavaScript into the panel process, so a
 * backend plugin inherits the database connection and the authentication
 * secrets and its capability grants cannot constrain it. The admin-facing
 * enable flow must say so, and must distinguish a frontend-only plugin that
 * ships no server-side code.
 *
 * These tests pin the HTTP surface the panel reads:
 *  - GET /api/plugins (admin) and GET /api/plugins/:name carry the disclosure;
 *  - the SAFETY_CONSENT_REQUIRED refusal carries it alongside the grants, so the
 *    consent dialog states trust at the moment of the decision;
 *  - the enable response carries it too, covering the one-click re-enable path
 *    where no dialog is shown.
 */

import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pluginRoutes } from '../../routes/plugins.js';
import { DISCLAIMER_VERSION } from '../safety.js';

const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-trust-'));

function entry(name: string, manifest: Record<string, any> = {}) {
  return {
    status: 'enabled',
    routes: [],
    tasks: new Map(),
    wsHandlers: new Map(),
    loadedAt: new Date().toISOString(),
    enabledAt: new Date().toISOString(),
    // The details endpoint reads the original config schema from the context.
    context: { originalConfig: undefined },
    manifest: {
      name,
      version: '1.0.0',
      displayName: name,
      description: `${name} fixture`,
      author: 'Tests',
      catalystVersion: '>=1.0.0',
      permissions: [],
      ...manifest,
    },
  };
}

const registryEntries = [
  // Ships backend code → imported into the panel process.
  entry('backend-plugin', {
    backend: { entry: 'backend/index.mjs' },
    permissions: ['server.read'],
  }),
  // Browser bundle only → nothing is loaded into the panel process.
  entry('frontend-only', {
    frontend: { entry: 'frontend/index.ts' },
    permissions: ['server.read'],
  }),
];

const enabledNames: string[] = [];

const pluginLoader = {
  getPluginsDir: () => pluginsDir,
  discoverSingle: async () => {},
  enablePlugin: async (name: string) => {
    enabledNames.push(name);
  },
  disablePlugin: async () => {},
  getRegistry: () => ({
    getAll: () => registryEntries,
    get: (name: string) => registryEntries.find((p) => p.manifest.name === name) ?? null,
    getExposedApiNames: () => [],
  }),
};

/** Row the enable gate reads. Null safety columns = never accepted. */
let safetyRow: Record<string, any> | null = null;

const prisma = {
  plugin: {
    findMany: async () => [],
    findUnique: async () => safetyRow,
  },
  pluginActionAudit: { create: async () => ({}) },
};

let currentUser: { id: string; permissions: string[] } = { id: 'u1', permissions: [] };

async function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('authenticate', async (request: any) => {
    request.user = currentUser;
  });
  await pluginRoutes(app as any, pluginLoader as any, prisma as any);
  await app.ready();
  return app;
}

const consentedRow = {
  safetyAcceptedAt: new Date(),
  safetyAcceptedBy: 'u1',
  safetyDisclaimerVersion: DISCLAIMER_VERSION,
  safetyAcceptedPluginVersion: '1.0.0',
  safetyAcceptedPermissions: ['server.read'],
  grantedPermissions: null,
  config: {},
  version: '1.0.0',
};

let app: any;

beforeAll(async () => {
  app = await buildApp();
});

afterAll(async () => {
  await app?.close();
  fs.rmSync(pluginsDir, { recursive: true, force: true });
});

describe('GET /api/plugins — execution disclosure per plugin', () => {
  it('marks a backend plugin as fully trusted code in the panel process', async () => {
    currentUser = { id: 'admin', permissions: ['admin.read'] };
    const res = await app.inject({ method: 'GET', url: '/api/plugins' });

    expect(res.statusCode).toBe(200);
    const byName = new Map<string, any>((res.json() as any).data.map((p: any) => [p.name, p]));
    expect(byName.get('backend-plugin').execution).toMatchObject({
      executionModel: 'in-process',
      fullProcessTrust: true,
      limitedTrustEnforceable: true,
    });
  });

  it('marks a plugin without backend code as frontend-only', async () => {
    currentUser = { id: 'admin', permissions: ['admin.read'] };
    const res = await app.inject({ method: 'GET', url: '/api/plugins' });

    const byName = new Map<string, any>((res.json() as any).data.map((p: any) => [p.name, p]));
    expect(byName.get('frontend-only').execution).toMatchObject({
      executionModel: 'frontend-only',
      fullProcessTrust: false,
      limitedTrustEnforceable: true,
    });
  });

  it('includes the disclosure in plugin details', async () => {
    currentUser = { id: 'admin', permissions: ['admin.read'] };
    safetyRow = consentedRow;
    const res = await app.inject({ method: 'GET', url: '/api/plugins/backend-plugin' });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.execution).toMatchObject({
      executionModel: 'in-process',
      fullProcessTrust: true,
    });
  });

  it('keeps the reduced non-admin inventory free of the disclosure', async () => {
    currentUser = { id: 'u1', permissions: ['server.view'] };
    const res = await app.inject({ method: 'GET', url: '/api/plugins' });

    // The reduced shape only bootstraps plugin UI; trust is an admin decision.
    expect(res.json().data[0].execution).toBeUndefined();
  });
});

describe('POST /api/plugins/:name/enable — trust stated at enable time', () => {
  it('carries the disclosure on the consent refusal', async () => {
    currentUser = { id: 'admin', permissions: ['admin.write'] };
    safetyRow = null; // never accepted → the gate refuses
    const res = await app.inject({
      method: 'POST',
      url: '/api/plugins/backend-plugin/enable',
      payload: { enabled: true },
    });

    expect(res.statusCode).toBe(409);
    const body = res.json();
    expect(body.code).toBe('SAFETY_CONSENT_REQUIRED');
    expect(body.requestedPermissions).toEqual(['server.read']);
    // The grants above are not a sandbox — stated before acceptance.
    expect(body.execution).toMatchObject({
      executionModel: 'in-process',
      fullProcessTrust: true,
      limitedTrustEnforceable: true,
    });
  });

  it('distinguishes a frontend-only plugin on the consent refusal', async () => {
    currentUser = { id: 'admin', permissions: ['admin.write'] };
    safetyRow = null;
    const res = await app.inject({
      method: 'POST',
      url: '/api/plugins/frontend-only/enable',
      payload: { enabled: true },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().execution).toMatchObject({
      executionModel: 'frontend-only',
      fullProcessTrust: false,
    });
  });

  it('reports the trust granted by a consented one-click enable', async () => {
    currentUser = { id: 'admin', permissions: ['admin.write'] };
    safetyRow = consentedRow;
    enabledNames.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/api/plugins/backend-plugin/enable',
      payload: { enabled: true },
    });

    expect(res.statusCode).toBe(200);
    expect(enabledNames).toEqual(['backend-plugin']);
    expect(res.json().execution).toMatchObject({
      executionModel: 'in-process',
      fullProcessTrust: true,
    });
  });

  it('reports frontend-only on a consented enable of a UI-only plugin', async () => {
    currentUser = { id: 'admin', permissions: ['admin.write'] };
    safetyRow = consentedRow;
    const res = await app.inject({
      method: 'POST',
      url: '/api/plugins/frontend-only/enable',
      payload: { enabled: true },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().execution).toMatchObject({
      executionModel: 'frontend-only',
      fullProcessTrust: false,
    });
  });
});