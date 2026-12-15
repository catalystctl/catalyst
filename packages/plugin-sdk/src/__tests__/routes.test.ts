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
