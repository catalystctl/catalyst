import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCipheriv } from 'node:crypto';
import {
  activateLicense,
  decryptPayload,
  defineLicensing,
  deriveKek,
  fromBase64Url,
  isSecureLicenseUrl,
  licensingAad,
  LicensingError,
  toBase64Url,
  unwrapDek,
  wrapDek,
  type PluginRuntimeContext,
} from '../licensing.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const NAME = 'licensed-plugin';
const VERSION = '1.0.0';
const INSTALL_ID = 'inst_test_1';
const LICENSE_KEY = 'key-123';
const AAD = licensingAad(NAME, VERSION);

function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function makeCtx(
  options: {
    config?: Record<string, unknown>;
    licensing?: Record<string, unknown>;
    storage?: Map<string, unknown>;
  } = {},
) {
  const storage = options.storage ?? new Map<string, unknown>();
  const log = logger();
  const ctx: PluginRuntimeContext = {
    manifest: {
      name: NAME,
      version: VERSION,
      licensing: {
        licenseServer: 'https://licenses.example.test/activate',
        encrypted: true,
        ...(options.licensing ?? {}),
      },
    },
    installId: INSTALL_ID,
    getConfig: <T = unknown>(key: string) => options.config?.[key] as T | undefined,
    getStorage: async <T = null>(key: string) => (storage.get(key) ?? null) as T,
    setStorage: async (key: string, value: unknown) => {
      storage.set(key, value);
    },
    logger: log,
  };
  return { ctx, storage, log };
}

function wrappedFor(dek: Uint8Array, key = LICENSE_KEY, installId = INSTALL_ID): string {
  return wrapDek(deriveKek(key, installId), dek, AAD);
}

const DEK = new Uint8Array(32).fill(7);

describe('licensing codec', () => {
  it('round-trips base64url and rejects malformed payloads', () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
    expect(() => fromBase64Url('ab!c')).toThrow(LicensingError);
    expect(() => fromBase64Url('@@@')).toThrowError(/invalid base64url/);
    expect(() => fromBase64Url('a')).toThrowError(/invalid base64url/);
    try {
      fromBase64Url('ab!c');
    } catch (err) {
      expect((err as LicensingError).code).toBe('INVALID_ENCODING');
    }
  });

  it('wraps, unwraps and rejects tampered keys, and seals payloads', () => {
    const wrapped = wrappedFor(DEK);
    expect(unwrapDek(deriveKek(LICENSE_KEY, INSTALL_ID), wrapped, AAD)).toEqual(DEK);
    expect(() => unwrapDek(deriveKek('wrong-key', INSTALL_ID), wrapped, AAD)).toThrow(LicensingError);
    expect(() => unwrapDek(deriveKek(LICENSE_KEY, INSTALL_ID), wrapped, licensingAad(NAME, '9.9.9'))).toThrowError(
      /did not authenticate/,
    );
    // encrypt/decrypt via the same seal path used for payloads
    const cipher = createPayloadCipher(DEK, 'export default 1;');
    expect(decryptPayload(DEK, cipher, AAD)).toBe('export default 1;');
  });
});

function createPayloadCipher(dek: Uint8Array, source: string): Uint8Array {
  // encryptPayload isn't public; mirror the envelope format (nonce || ciphertext || tag).
  const nonce = new Uint8Array(12).fill(3);
  const cipher = createCipheriv('aes-256-gcm', dek, nonce);
  cipher.setAAD(AAD);
  const body = Buffer.concat([cipher.update(new TextEncoder().encode(source)), cipher.final()]);
  const tag = cipher.getAuthTag();
  return new Uint8Array(Buffer.concat([nonce, body, tag]));
}

describe('defineLicensing', () => {
  it('rejects insecure server URLs and out-of-range TTLs', () => {
    expect(() => defineLicensing({ licenseServer: 'http://vendor.example/activate' })).toThrowError(
      /https URL/,
    );
    expect(defineLicensing({ licenseServer: 'http://localhost:9000/activate' }).licenseServer).toContain('localhost');
    expect(() => defineLicensing({ licenseServer: 'https://vendor.example/activate', cacheTtlHours: 0 })).toThrowError(
      /cacheTtlHours/,
    );
  });

  it('classifies secure URLs', () => {
    expect(isSecureLicenseUrl('https://a.example/x')).toBe(true);
    expect(isSecureLicenseUrl('http://localhost:1234/x')).toBe(true);
    expect(isSecureLicenseUrl('http://127.0.0.1:1234/x')).toBe(true);
    expect(isSecureLicenseUrl('http://[::1]:1234/x')).toBe(true);
    expect(isSecureLicenseUrl('http://vendor.example/x')).toBe(false);
    expect(isSecureLicenseUrl('not a url')).toBe(false);
  });
});

describe('activateLicense', () => {
  const NOW = new Date('2026-12-15T12:00:00.000Z');

  it('caps the cache expiry at the declared cacheTtlHours', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          wrappedDek: wrappedFor(DEK),
          expiresAt: '2099-01-01T00:00:00.000Z',
          entitlements: ['pro'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { ctx, storage } = makeCtx({
      config: { licenseKey: LICENSE_KEY },
      licensing: { cacheTtlHours: 1 },
    });

    const activation = await activateLicense(ctx, { now: () => NOW });
    expect(activation.enabled).toBe(true);
    expect(activation.dek).toEqual(DEK);
    expect(activation.expiresAt).toBe(new Date(NOW.getTime() + 3_600_000).toISOString());
    const record = storage.get('licensing.activation') as any;
    expect(record.expiresAt).toBe(activation.expiresAt);

    // Still cached 30 minutes later.
    const cached = await activateLicense(ctx, { now: () => new Date(NOW.getTime() + 1_800_000) });
    expect(cached.cached).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past the TTL the cache is ignored and the vendor is asked again.
    await activateLicense(ctx, { now: () => new Date(NOW.getTime() + 2 * 3_600_000) });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://licenses.example.test/activate');
    expect(init.redirect).toBe('error');
    expect(init.credentials).toBe('omit');
  });

  it('honours a server expiry earlier than the TTL', async () => {
    const earlier = new Date(NOW.getTime() + 600_000).toISOString();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ ok: true, wrappedDek: wrappedFor(DEK), expiresAt: earlier }),
          { status: 200 },
        ),
      ),
    );
    const { ctx } = makeCtx({ config: { licenseKey: LICENSE_KEY }, licensing: { cacheTtlHours: 24 } });
    const activation = await activateLicense(ctx, { now: () => NOW });
    expect(activation.expiresAt).toBe(earlier);
  });

  it('ignores legacy cache records whose expiry exceeds the declared TTL', async () => {
    const storage = new Map<string, unknown>();
    storage.set('licensing.activation', {
      installId: INSTALL_ID,
      wrappedDek: wrappedFor(DEK),
      expiresAt: '2099-01-01T00:00:00.000Z',
      entitlements: [],
      activatedAt: new Date(NOW.getTime() - 2 * 3_600_000).toISOString(),
    });
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          wrappedDek: wrappedFor(DEK),
          expiresAt: new Date(NOW.getTime() + 600_000).toISOString(),
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { ctx } = makeCtx({ config: { licenseKey: LICENSE_KEY }, licensing: { cacheTtlHours: 1 }, storage });
    const activation = await activateLicense(ctx, { now: () => NOW });
    expect(activation.cached).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses insecure license servers and redirects', async () => {
    const { ctx: insecure } = makeCtx({
      config: { licenseKey: LICENSE_KEY },
      licensing: { licenseServer: 'http://vendor.example.test/activate' },
    });
    const err = await activateLicense(insecure, { now: () => NOW }).catch((e) => e);
    expect(err).toBeInstanceOf(LicensingError);
    expect((err as LicensingError).code).toBe('INSECURE_URL');

    const fetchMock = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { message: 'unexpected redirect' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { ctx } = makeCtx({ config: { licenseKey: LICENSE_KEY } });
    const redirectErr = await activateLicense(ctx, { now: () => NOW }).catch((e) => e);
    expect((redirectErr as LicensingError).code).toBe('REDIRECT_BLOCKED');

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    const unreachable = await activateLicense(ctx, { now: () => NOW }).catch((e) => e);
    expect((unreachable as LicensingError).code).toBe('UNREACHABLE');
  });

  it('uses stable error codes for every failure path', async () => {
    const { ctx: noKey } = makeCtx({ config: {} });
    await expect(activateLicense(noKey, { now: () => NOW })).rejects.toMatchObject({ code: 'NO_LICENSE_KEY' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: false, code: 'BAD_KEY' }), { status: 403 })),
    );
    const { ctx: rejected } = makeCtx({ config: { licenseKey: LICENSE_KEY } });
    await expect(activateLicense(rejected, { now: () => NOW })).rejects.toMatchObject({
      code: 'REJECTED',
      message: expect.stringContaining('403 BAD_KEY'),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            wrappedDek: toBase64Url(new Uint8Array(40).fill(1)),
            expiresAt: '2099-01-01T00:00:00.000Z',
          }),
          { status: 200 },
        ),
      ),
    );
    const { ctx: badWrap } = makeCtx({ config: { licenseKey: LICENSE_KEY } });
    await expect(activateLicense(badWrap, { now: () => NOW })).rejects.toMatchObject({ code: 'BAD_WRAP' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    );
    const { ctx: badResponse } = makeCtx({ config: { licenseKey: LICENSE_KEY } });
    await expect(activateLicense(badResponse, { now: () => NOW })).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
    });
  });

  it('degrades gracefully under failMode: open for non-encrypted plugins', async () => {
    const { ctx, log } = makeCtx({
      config: {},
      licensing: { encrypted: false, failMode: 'open' },
    });
    const activation = await activateLicense(ctx, { now: () => NOW });
    expect(activation).toMatchObject({ enabled: false, dek: null });
    expect(activation.error).toMatch(/no license key/);
    expect(log.error).toHaveBeenCalled();
  });

  it('allows http on loopback', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          wrappedDek: wrappedFor(DEK),
          expiresAt: new Date(NOW.getTime() + 600_000).toISOString(),
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { ctx } = makeCtx({
      config: { licenseKey: LICENSE_KEY },
      licensing: { licenseServer: 'http://localhost:8787/activate' },
    });
    const activation = await activateLicense(ctx, { now: () => NOW });
    expect(activation.enabled).toBe(true);
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('http://localhost:8787/activate');
  });
});
