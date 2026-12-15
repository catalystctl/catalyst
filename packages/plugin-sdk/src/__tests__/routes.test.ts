import { describe, expect, it } from 'vitest';
import { defineRoutes } from '../routes.js';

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
