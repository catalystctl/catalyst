import { describe, it, expect } from 'vitest';
import { PluginManifestSchema } from '../validator.js';

const baseManifest = {
  name: 'test-plugin',
  version: '1.0.0',
  displayName: 'Test Plugin',
  description: 'A test',
  author: 'Someone',
  catalystVersion: '>=1.0.0',
  permissions: [],
};

describe('PluginManifestSchema catalystVersion ranges', () => {
  it('accepts semver range forms the loader understands', () => {
    for (const range of ['>=1.0.0', '>1.2.3', '<=2.0.0', '=1.95.4', '1.0.0']) {
      expect(PluginManifestSchema.parse({ ...baseManifest, catalystVersion: range }).catalystVersion).toBe(range);
    }
  });

  it('rejects meaningless values instead of accepting any non-empty string', () => {
    for (const bad of ['', 'banana', '^1.0.0', '1.x', '>=1.0']) {
      expect(() => PluginManifestSchema.parse({ ...baseManifest, catalystVersion: bad })).toThrow(
        /catalystVersion/,
      );
    }
  });

  it('keeps frontend hasTabs/hasComponents flags', () => {
    const parsed = PluginManifestSchema.parse({
      ...baseManifest,
      frontend: { entry: 'frontend/index.ts', hasTabs: true, hasComponents: false },
    });
    expect(parsed.frontend).toEqual({ entry: 'frontend/index.ts', hasTabs: true, hasComponents: false });
  });
});
