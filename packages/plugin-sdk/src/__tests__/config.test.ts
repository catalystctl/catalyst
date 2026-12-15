import { describe, expect, it } from 'vitest';
import { configField, createConfigSchema, defineConfig } from '../config.js';

describe('plugin SDK config schema', () => {
  it('applies defaults, optionality and bounds', () => {
    const schema = createConfigSchema(
      defineConfig({
        greeting: configField({ type: 'string', default: 'hello', min: 2, max: 10 }),
        count: { type: 'number', default: 3 },
        optionalText: { type: 'text', required: false },
        mode: { type: 'select', enum: ['fast', 'safe'], default: 'safe' },
        extra: { type: 'object', required: false },
        list: { type: 'array', default: [] },
      }),
    );

    expect(schema.parse({})).toEqual({
      greeting: 'hello',
      count: 3,
      mode: 'safe',
      list: [],
    });
    expect(schema.safeParse({ greeting: 'a' }).success).toBe(false);
    expect(schema.safeParse({ greeting: 'way too long!!' }).success).toBe(false);
    expect(schema.safeParse({ mode: 'other' }).success).toBe(false);
    expect(schema.safeParse({ greeting: 'ok', mode: 'fast' }).success).toBe(true);
  });

  it('supports select fields with label/value options', () => {
    const schema = createConfigSchema({
      color: { type: 'select', options: [{ label: 'Red', value: 'red' }] },
    });
    expect(schema.parse({ color: 'red' })).toEqual({ color: 'red' });
    expect(schema.safeParse({ color: 1 }).success).toBe(false);
  });
});
