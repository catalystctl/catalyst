import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { registerApiVersioning, API_ALIAS_SUNSET, rewriteVersionedApiUrl, successorVersionPath } from '../lib/api-version.js';

describe('API version routing helpers', () => {
  it('rewrites /api/v1 to the unversioned route while preserving the query string', () => {
    expect(rewriteVersionedApiUrl('/api/v1/servers')).toBe('/api/servers');
    expect(rewriteVersionedApiUrl('/api/v1/servers?page=2&limit=10')).toBe('/api/servers?page=2&limit=10');
    expect(rewriteVersionedApiUrl('/api/v1')).toBe('/api');
    expect(rewriteVersionedApiUrl('/api/v1?x=1')).toBe('/api?x=1');
    expect(rewriteVersionedApiUrl('/api/servers')).toBe('/api/servers');
    expect(rewriteVersionedApiUrl('/health')).toBe('/health');
    expect(rewriteVersionedApiUrl('/api/v2/servers')).toBe('/api/v2/servers');
  });

  it('computes the canonical successor path for legacy aliases', () => {
    expect(successorVersionPath('/api/servers/abc?x=1')).toBe('/api/v1/servers/abc');
    expect(successorVersionPath('/api/v1/servers/abc')).toBeUndefined();
    expect(successorVersionPath('/health')).toBeUndefined();
  });

  it('serves both versions and marks only the legacy alias deprecated', async () => {
    const app = Fastify({ logger: false, rewriteUrl: (req) => rewriteVersionedApiUrl(req.url ?? '') });
    registerApiVersioning(app);
    app.get('/api/ping', async () => ({ ok: true }));
    await app.ready();

    const versioned = await app.inject({ method: 'GET', url: '/api/v1/ping?x=1' });
    expect(versioned.statusCode).toBe(200);
    expect(versioned.headers.deprecation).toBeUndefined();
    expect(versioned.headers.sunset).toBeUndefined();

    const alias = await app.inject({ method: 'GET', url: '/api/ping?x=1' });
    expect(alias.statusCode).toBe(200);
    expect(alias.headers.deprecation).toBe('true');
    expect(alias.headers.sunset).toBe(API_ALIAS_SUNSET);
    expect(alias.headers.link).toContain('</api/v1/ping>; rel="successor-version"');

    await app.close();
  });
});
