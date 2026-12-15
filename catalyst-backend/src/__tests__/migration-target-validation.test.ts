/**
 * Regression (audit 01-backend-security #13): the migration client accepted
 * any URL (including metadata/private addresses) and disabled TLS
 * verification unconditionally while sending the Pterodactyl API key.
 */
import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import {
  assertMigrationTargetUrl,
  normalizePinnedFingerprint,
  resolveMigrationTlsConfig,
  MigrationTargetError,
} from '../lib/migration-url.js';
import { migrationRoutes } from '../routes/migration.js';

const publicLookup = async () => [{ address: '93.184.216.34' }];
const privateLookup = async () => [{ address: '10.0.0.5' }];

async function expectTargetError(promise: Promise<unknown>, code?: string) {
  await expect(promise).rejects.toBeInstanceOf(MigrationTargetError);
  if (code) {
    try {
      await promise;
    } catch (err: any) {
      expect(err.code).toBe(code);
    }
  }
}

describe('assertMigrationTargetUrl', () => {
  it('accepts an https public target', async () => {
    const url = await assertMigrationTargetUrl('https://panel.example.com/', {
      allowInsecure: false,
      allowPrivate: false,
      lookup: publicLookup,
    });
    expect(url.protocol).toBe('https:');
    expect(url.toString().replace(/\/+$/, '')).toBe('https://panel.example.com');
  });

  it('rejects plaintext http unless explicitly allowed', async () => {
    await expectTargetError(
      assertMigrationTargetUrl('http://panel.example.com', {
        allowInsecure: false,
        allowPrivate: false,
        lookup: publicLookup,
      }),
      'INSECURE_PROTOCOL',
    );
    const allowed = await assertMigrationTargetUrl('http://panel.example.com', {
      allowInsecure: true,
      allowPrivate: false,
      lookup: publicLookup,
    });
    expect(allowed.protocol).toBe('http:');
  });

  it('rejects non-http(s) schemes and URLs with embedded credentials', async () => {
    await expectTargetError(
      assertMigrationTargetUrl('file:///etc/passwd', { allowInsecure: true, allowPrivate: true }),
      'INVALID_URL',
    );
    await expectTargetError(
      assertMigrationTargetUrl('https://user:pass@panel.example.com', { lookup: publicLookup }),
      'INVALID_URL',
    );
  });

  it('blocks loopback, private, link-local and metadata targets', async () => {
    for (const target of [
      'https://localhost',
      'https://127.0.0.1',
      'https://169.254.169.254/latest/meta-data',
      'https://10.1.2.3',
      'https://192.168.1.10',
      'https://[::1]',
      'https://[::ffff:169.254.169.254]',
      'https://metadata.google.internal.local',
    ]) {
      await expect(
        assertMigrationTargetUrl(target, {
          allowInsecure: false,
          allowPrivate: false,
          lookup: publicLookup,
        }),
      ).rejects.toBeInstanceOf(MigrationTargetError);
    }
  });

  it('blocks a hostname that resolves to a private address', async () => {
    await expect(
      assertMigrationTargetUrl('https://intranet.example.com', {
        allowInsecure: false,
        allowPrivate: false,
        lookup: privateLookup,
      }),
    ).rejects.toBeInstanceOf(MigrationTargetError);
  });

  it('allows private targets only when explicitly opted in', async () => {
    const url = await assertMigrationTargetUrl('https://10.1.2.3', {
      allowInsecure: false,
      allowPrivate: true,
    });
    expect(url.hostname).toBe('10.1.2.3');
  });
});

describe('migration TLS configuration', () => {
  it('enables certificate verification by default', () => {
    expect(resolveMigrationTlsConfig({})).toEqual({
      rejectUnauthorized: true,
      pinnedCertificateSha256: null,
    });
  });

  it('accepts a pinned SHA-256 fingerprint and rejects malformed pins', () => {
    const pin = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
    const normalized = normalizePinnedFingerprint(pin);
    expect(normalized).toHaveLength(64);
    expect(
      resolveMigrationTlsConfig({ MIGRATION_TLS_PINNED_FINGERPRINT: pin }),
    ).toEqual({
      rejectUnauthorized: false,
      pinnedCertificateSha256: normalized,
    });
    expect(() =>
      resolveMigrationTlsConfig({ MIGRATION_TLS_PINNED_FINGERPRINT: 'not-a-pin' }),
    ).toThrow();
  });
});

describe('POST /api/admin/migration/test rejects unsafe targets', () => {
  it('returns 400 for a loopback plaintext URL before connecting', async () => {
    const app = Fastify({ logger: false });
    app.decorate('authenticate', async (request: any) => {
      request.user = {
        userId: 'migration-test-admin',
        email: 'admin@example.com',
        username: 'admin',
        permissions: ['migration.manage'],
      };
    });
    app.register(migrationRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/migration/test',
      payload: { url: 'http://127.0.0.1:9', key: 'ptla_test' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    await app.close();
  });
});
