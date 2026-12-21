import { describe, expect, it } from 'vitest';
import { collectManifestErrors, validatePluginManifest, CATALYST_MIN_VERSION } from '../manifest.js';

function valid(overrides: Record<string, unknown> = {}) {
  return {
    name: 'demo-plugin',
    version: '1.0.0',
    displayName: 'Demo',
    description: 'Demo plugin',
    author: 'Tests',
    catalystVersion: CATALYST_MIN_VERSION,
    permissions: ['server.read'],
    backend: { entry: 'backend/index.js' },
    ...overrides,
  };
}

describe('validatePluginManifest', () => {
  it('accepts a valid manifest', () => {
    expect(validatePluginManifest(valid()).name).toBe('demo-plugin');
  });

  it('rejects malformed catalystVersion ranges', () => {
    expect(collectManifestErrors(valid({ catalystVersion: 'banana' }))).toEqual(
      expect.arrayContaining([expect.stringContaining('catalystVersion')]),
    );
    expect(collectManifestErrors(valid({ catalystVersion: '>=1.95.0' }))).toEqual([]);
  });

  it('rejects user permission entries the panel rejects', () => {
    const errors = collectManifestErrors(
      valid({
        userPermissions: [
          { id: '*', label: 'Wildcard' },
          { id: 'ok.view', label: 'x'.repeat(65) },
          { id: 'ok.view', label: 'Duplicate' },
        ],
      }),
    );
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });

  it('validates user permission grant families like the panel', () => {
    expect(collectManifestErrors(valid({
      userPermissions: [{ id: 'tickets.manage', label: 'Manage', scope: 'server' }],
    }))).toEqual([]);
    expect(collectManifestErrors(valid({
      userPermissions: [{ id: 'tickets.manage', label: 'Manage', scope: 'node' }],
    }))).toEqual(expect.arrayContaining([expect.stringContaining('userPermissions[0].scope')]));
  });

  it('validates backend/frontend entry blocks and licensing URLs', () => {
    expect(collectManifestErrors(valid({ backend: {} }))).toEqual(
      expect.arrayContaining([expect.stringContaining('backend.entry')]),
    );
    expect(collectManifestErrors(valid({ frontend: { entry: 'frontend/index.ts', hasTabs: 'yes' } }))).toEqual(
      expect.arrayContaining([expect.stringContaining('frontend.hasTabs')]),
    );
    expect(
      collectManifestErrors(valid({ licensing: { licenseServer: 'http://vendor.example/activate' } })),
    ).toEqual(expect.arrayContaining([expect.stringContaining('licensing.licenseServer')]));
    expect(
      collectManifestErrors(valid({ licensing: { licenseServer: 'https://vendor.example/activate', cacheTtlHours: 0 } })),
    ).toEqual(expect.arrayContaining([expect.stringContaining('cacheTtlHours')]));
  });
});
