/**
 * Regression (audit 01-backend-security #13): the migration client accepted
 * any URL (including metadata/private addresses) and disabled TLS
 * verification unconditionally while sending the Pterodactyl API key.
 */
import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import http2 from 'node:http2';
import crypto from 'node:crypto';
import {
  assertMigrationTargetUrl,
  normalizePinnedFingerprint,
  resolveMigrationTlsConfig,
  MigrationTargetError,
} from '../lib/migration-url.js';
import { migrationRoutes } from '../routes/migration.js';
import { PterodactylClient } from '../services/migration/pterodactyl-client.js';

const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDCTCCAfGgAwIBAgIUF6vyPixNh8c9uwnrfpU47QHzA5cwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIxNTA1MTAxN1oXDTM2MTIx
MjA1MTAxN1owFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAwL4OZBKMFbTYY8Kx3HBwLHPi9jZ8xjCVShgwFK+5S9FY
axwtt8GxHM/oRLbIz/LmvurxmDNnZTrnQHoZXsKFmDIyb7UGHj5Gn3WHUDBvPC3g
+10Zhs35Ztb4vF9qQL9sAxh2ThqTT9CF2XV8LBp++QWlFQ/cvqd+JT2IBbikd8Ua
Pj26eNTY/ZNf0/6Xy+oWEKb0EfzaG3iTNUxIXg+sePAJ8kMhM2gxQ9YhMND89KqT
CFx7ux7rb6ZeGmlvXU1NIh6UJ/OfwIy/SyUMBPZJsX+aYcWhjn7txSPEI9twR53m
XdiVldE6GrY3r3b+QlQ1/pWeaoISTjqFFWRBSXYakwIDAQABo1MwUTAdBgNVHQ4E
FgQUXRckGz8vLSCQkT9cXoxCZvAkR5YwHwYDVR0jBBgwFoAUXRckGz8vLSCQkT9c
XoxCZvAkR5YwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEArGWp
sdIZX7W7QAn7ZgFU0x2G1JPcjHiZlB7Z9yoJ6zjNO0iEE3/QPVsd0SYDm59JnUzz
ikWpzu7n0wiVwEQKJy7OlWFE6rPZ/3c4YkYJBVi3sxyrLCJoLzQNkPC3NXpSFRi8
FfV1koxK6gmWR4YhRwQ6stqzjlfojrNicF91AbZMQPOHOeMEDlnFyfcXCetfmc83
ACARP0WovLF/Rrs4chOrxU3enBnClExQkRSp5FB0Fsi3orCMVa0gvpMICJWecxiL
pHc+ZLPfYLABsmbV2IIEdiGyLW/DJwWHWQG215aVZiYiwyZjQZwsoQUqE08UM7k5
0U+BHaT7hPNMsde8WQ==
-----END CERTIFICATE-----
`;
const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDAvg5kEowVtNhj
wrHccHAsc+L2NnzGMJVKGDAUr7lL0VhrHC23wbEcz+hEtsjP8ua+6vGYM2dlOudA
ehlewoWYMjJvtQYePkafdYdQMG88LeD7XRmGzflm1vi8X2pAv2wDGHZOGpNP0IXZ
dXwsGn75BaUVD9y+p34lPYgFuKR3xRo+Pbp41Nj9k1/T/pfL6hYQpvQR/NobeJM1
TEheD6x48AnyQyEzaDFD1iEw0Pz0qpMIXHu7Hutvpl4aaW9dTU0iHpQn85/AjL9L
JQwE9kmxf5phxaGOfu3FI8Qj23BHneZd2JWV0Toatjevdv5CVDX+lZ5qghJOOoUV
ZEFJdhqTAgMBAAECggEADW+SQD6cvkyfgwDI9kVuRGMFsMUmmIg9d+9MtrxzLcpX
oAvUUglyB8Ckf9nAEOLtW+Sz17jJneBny3JXf2gO+QeSxX+4f/Y2ZRpDxv7BWlAW
bV9VjrSgDJ+ysirylLXjWSnk4Vfv6fHuyrRqZgao0EIo+lljOXUikYUDDOcMq/6V
61qMw+9xUi0YEY9B4Dv62gzINTdZZ1hcfEzsexOccnZCuk8pUvOBFgs3T3nQZPkk
UhJ4C0HscAGDkXd3mfQ+TPadGEzzirkyOGlR84vaDqV3DtYzkOaGAcFwaja7NAHS
dPDLGutD8J6kVmm1g88S4EAoR3KvOsYVwXp2wGpbsQKBgQDrFI9t9aGdE7volMBt
MmJKC+Y6ZQ3jgBeNfaY0wWiQRUJrEZOov4D8FOpDejZCYM0xmNya514XzHzHasKb
7csaYMHejAs2bOogfbHYOOOaWh5AZpa0/pNp+1d21Fl4BJVYezCYo5++JWlM3VSc
q2iQLSfyDp63XsBieYrrKSu+gwKBgQDR5PuJpgPJCH+A9e37jt0bVfD8W7v2w6A9
hSMwYucS5VQQiuaTCRSRFFfpVHqD9FtG3M8wxxdHd65q5Sn5YFThA/AGRwn1Lrjl
0m9X8qL/5J4VPHqFnlgeGHKNCve0snzGU6qlr6+Z1O9lT+6qA9JAy5IfepHee2i8
AOW8SU12sQKBgANwnpSuVnoU8tf5bUNrzFJnECxklCpzEmUopIj7F4uc59bnP/Dl
NH77012/aRHZlscWBIxjvFW+0UidwFFFzoYJSmz2Qae/OkHVdQfD9Vip3u10Uto9
K20Ol34Op2yBLKpJyzFAm7LNm1fbmURdob8SWhZJrnricRA/1Q+R36j/AoGBAM8k
svHnu3idQGhfTVykY6XkrQ4A4oHoEq5kRJQuJ2pIlSw2SNP3dCqx7wjBbJ/pemN2
66tx8JGBlcq9Gy2XWm0vW6R2W2dzktqNUYF0XlU4pKLEqw5PdRtOeU6k8k2MkQOR
8qnNtvmUYiaUOi/j0Y5M2Yrjhi4RkQ1pvVCS7zYhAoGAPUz/b5NntQ6pDYSV7Qtv
L4tGXB13vLWIH678uyaai3noyR9JrEdTmbeptRtxWFjle5j1AJBn8rz37+mQSZlM
jkw0mNrI6HieapGtanvMYchm9YxsvNNlgXjduBfzvIaMWYeUETATRQaqOx9hn6WQ
ZEPpz75KD2+YHEhjO4t2UFc=
-----END PRIVATE KEY-----
`;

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

describe('migration client TLS pinning', () => {
  it('verifies the pinned certificate before sending the API key', async () => {
    const received: string[] = [];
    const server = http2.createSecureServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT });
    server.on('stream', (stream: any, headers: any) => {
      received.push(String(headers.authorization || ''));
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end(JSON.stringify({ data: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port as number;
    const pin = crypto
      .createHash('sha256')
      .update(new crypto.X509Certificate(TEST_TLS_CERT).raw)
      .digest('hex');
    const logger = { info() {}, warn() {}, error() {}, debug() {} };

    const bad = new PterodactylClient(
      `https://127.0.0.1:${port}`,
      'ptla_test_key',
      logger,
      undefined,
      true,
      '0'.repeat(64),
    );
    await expect((bad as any).ensureConnected()).rejects.toMatchObject({
      code: 'TLS_PIN_MISMATCH',
    });
    expect(received).toHaveLength(0);
    bad.close();

    const good = new PterodactylClient(
      `https://127.0.0.1:${port}`,
      'ptla_test_key',
      logger,
      undefined,
      true,
      pin,
    );
    const nodes = await (good as any).request({ path: '/api/application/nodes' });
    expect(nodes).toEqual({ data: [] });
    expect(received[0]).toBe('Bearer ptla_test_key');
    good.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
