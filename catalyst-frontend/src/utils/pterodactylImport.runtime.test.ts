import { describe, expect, it } from 'vitest';
import { convertPterodactylEgg } from './pterodactylImport';

describe('convertPterodactylEgg runtime policy (issue #394)', () => {
  it('carries the Catalyst runtime extension into template features', () => {
    const runtime = {
      directories: ['world'],
      javaMemory: { enabled: false },
      eula: { enabled: false },
      steamcmd: { retryOnSelfUpdate: false },
      steamCompat: { implicitDefaults: false },
    };
    const converted = convertPterodactylEgg({
      name: 'Paper',
      docker_images: { java: 'ghcr.io/pterodactyl/yolks:java_21' },
      startup: 'java -jar server.jar',
      config: { stop: 'stop' },
      scripts: { installation: { script: 'echo install' } },
      variables: [],
      catalyst: { runtime },
    });

    expect((converted.features as Record<string, unknown>).runtime).toEqual(runtime);
  });

  it('leaves runtime unset for eggs that do not declare it', () => {
    const converted = convertPterodactylEgg({
      name: 'Fabric',
      docker_images: { java: 'ghcr.io/pterodactyl/yolks:java_21' },
      startup: 'java -jar server.jar',
      config: { stop: 'stop' },
      scripts: { installation: { script: 'echo install' } },
      variables: [],
    });

    expect((converted.features as Record<string, unknown>).runtime).toBeUndefined();
  });
});