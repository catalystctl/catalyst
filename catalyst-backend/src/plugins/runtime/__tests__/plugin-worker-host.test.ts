import { describe, expect, it } from 'vitest';
import { PluginWorkerHost } from '../plugin-worker-host.js';

describe('PluginWorkerHost', () => {
  it('fails closed when the worker entry cannot be loaded', async () => {
    const host = new PluginWorkerHost(
      {
        name: 'isolated-test',
        version: '1.0.0',
        displayName: 'Isolated test',
        description: '',
        author: 'test',
        catalystVersion: '1.0.0',
        permissions: [],
        runtime: 'isolated',
      },
      new URL('../worker.ts', import.meta.url).pathname,
      '/tmp/catalyst-no-such-plugin-entry.mjs',
      { dispatch: async () => undefined },
    );

    await expect(host.start()).rejects.toThrow(/failed to load|Cannot find module/);
    await host.terminate();
  });
});
