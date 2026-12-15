import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { z } from 'zod';
import {
  ResponseValidationError,
  successDataStringArraySchema,
  validatedResponse,
  validateResponse,
} from '../response-validation.js';

describe('response validation', () => {
  it('returns the parsed payload when it matches the schema', () => {
    const parsed = validateResponse(
      successDataStringArraySchema,
      { success: true, data: ['server.read'] },
      'PermissionsResponse',
      () => { throw new Error('report should not be called'); },
    );
    expect(parsed.data).toEqual(['server.read']);
  });

  it('throws a ResponseValidationError with the failing paths', () => {
    const reported: ResponseValidationError[] = [];
    expect(() =>
      validateResponse(
        successDataStringArraySchema,
        { success: true, data: [42] },
        'PermissionsResponse',
        (error) => reported.push(error),
      ),
    ).toThrow(ResponseValidationError);
    expect(reported).toHaveLength(1);
    expect(reported[0].schemaName).toBe('PermissionsResponse');
    expect(reported[0].issues.join('\n')).toContain('data.0');
  });

  it('rejects a drifted response in preSerialization and passes a valid one', async () => {
    const app = Fastify({ logger: false });
    const schema = z.object({ success: z.literal(true), data: z.array(z.string()) });
    app.get('/ok', {
      preSerialization: validatedResponse(schema, 'OkResponse', () => {}),
    }, async () => ({ success: true, data: ['a'] }));
    app.get('/bad', {
      preSerialization: validatedResponse(schema, 'BadResponse', () => {}),
    }, async () => ({ success: true, data: [1] }));

    const ok = await app.inject({ method: 'GET', url: '/ok' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ success: true, data: ['a'] });

    const bad = await app.inject({ method: 'GET', url: '/bad' });
    expect(bad.statusCode).toBe(500);
    await app.close();
  });
});
