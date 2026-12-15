import { describe, expect, it } from 'vitest';
import { createConfigSchema } from '../config.js';

describe('createConfigSchema', () => {
  it('applies bounds to optional and default string fields without throwing', () => {
    const schema = createConfigSchema({
      host: { type: 'string', min: 2, default: 'panel.local' },
      label: { type: 'string', max: 10 },
      note: { type: 'text', min: 2, max: 5 },
      secret: { type: 'password', min: 4 },
    });

    expect(schema.parse({ note: 'abc', secret: 'abcd' })).toEqual({
      host: 'panel.local',
      note: 'abc',
      secret: 'abcd',
    });
    expect(schema.safeParse({ host: 'x', note: 'abc', secret: 'abcd' }).success).toBe(false);
    expect(schema.safeParse({ host: 'ok', label: 'this-is-too-long', note: 'abc', secret: 'abcd' }).success).toBe(false);
    expect(schema.safeParse({ host: 'ok', note: 'a', secret: 'abcd' }).success).toBe(false);
    expect(schema.safeParse({ host: 'ok', note: 'abc', secret: 'abc' }).success).toBe(false);
    expect(schema.safeParse({ host: 'ok', label: 'short', note: 'abc', secret: 'abcd' }).success).toBe(true);
  });

  it('enforces min/max bounds on number fields', () => {
    const schema = createConfigSchema({
      n: { type: 'number', min: 5, max: 10 },
      optionalBound: { type: 'number', max: 3, default: 2 },
    });
    expect(schema.safeParse({ n: 1000 }).success).toBe(false);
    expect(schema.safeParse({ n: 1 }).success).toBe(false);
    expect(schema.safeParse({ n: 7 }).success).toBe(true);
    expect(schema.parse({ n: 7 })).toEqual({ n: 7, optionalBound: 2 });
    expect(schema.safeParse({ n: 7, optionalBound: 4 }).success).toBe(false);
  });

  it('accepts numeric select option values and rejects non-option values', () => {
    const schema = createConfigSchema({
      shards: { type: 'select', options: [{ label: 'One', value: 1 }, { label: 'Two', value: 2 }] },
      mode: { type: 'select', enum: ['fast', 'safe'], required: true },
    });
    expect(schema.safeParse({ shards: 1, mode: 'fast' }).success).toBe(true);
    expect(schema.safeParse({ shards: '1', mode: 'fast' }).success).toBe(false);
    expect(schema.safeParse({ shards: 3, mode: 'fast' }).success).toBe(false);
    expect(schema.safeParse({ mode: 'other' }).success).toBe(false);
  });

  it('keeps required and optional semantics', () => {
    const schema = createConfigSchema({
      requiredString: { type: 'string', required: true },
      optionalString: { type: 'string' },
      withDefault: { type: 'boolean', default: true, required: true },
    });
    expect(schema.safeParse({ requiredString: 'yes' }).success).toBe(true);
    expect(schema.safeParse({ requiredString: 'yes' }).data).toEqual({
      requiredString: 'yes',
      withDefault: true,
    });
    expect(schema.safeParse({}).success).toBe(false);
  });
});
