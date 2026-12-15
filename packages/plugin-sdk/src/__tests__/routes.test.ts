import { describe, expect, it } from 'vitest';
import { defineRoutes, PluginRouteBuilder } from '../routes.js';

describe('route registration builder', () => {
  it('records routes in definition order with their HTTP methods', () => {
    const handler = () => 'ok';
    const routes = defineRoutes((router) => {
      router.get('/items', handler);
      router.post('/items', handler);
      router.put('/items/:id', handler);
      router.patch('/items/:id', handler);
      router.del('/items/:id', handler);
    });
    expect(routes.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /items',
      'POST /items',
      'PUT /items/:id',
      'PATCH /items/:id',
      'DELETE /items/:id',
    ]);
    expect(routes.every((r) => r.handler === handler)).toBe(true);
  });

  it('returns a fresh route list from an empty builder', () => {
    expect(new PluginRouteBuilder().build()).toEqual([]);
  });
});

describe('defineRoutes', () => {
  it('forwards auth mode, required permissions, hooks and schema', async () => {
    const handler = async () => ({ success: true });
    const onRequest = async () => {};
    const preHandler = async () => {};
    const routes = defineRoutes((router) => {
      router.get('/hello', handler, {
        config: { auth: 'public' },
        onRequest,
        schema: { response: { 200: { type: 'object' } } },
      });
      router.post('/admin', handler, {
        preHandler,
        config: { auth: 'required', requiredPermissions: ['admin.write'] },
      });
      router.del('/thing', handler);
      router.patch('/thing', handler);
      router.put('/thing', handler);
    });

    expect(routes).toHaveLength(5);
    expect(routes[0]).toMatchObject({
      method: 'GET',
      url: '/hello',
      handler,
      config: { auth: 'public' },
      onRequest,
      schema: { response: { 200: { type: 'object' } } },
    });
    expect(routes[1]).toMatchObject({
      method: 'POST',
      url: '/admin',
      preHandler,
      config: { auth: 'required', requiredPermissions: ['admin.write'] },
    });
    expect(routes.map((route) => route.method)).toEqual(['GET', 'POST', 'DELETE', 'PATCH', 'PUT']);
  });
});
