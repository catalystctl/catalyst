import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatZodIssues, ZOD_ISSUE_TO_VALIDATION_CODE } from '../lib/validation.js';

function codesFor(schema: z.ZodType, value: unknown) {
  const result = schema.safeParse(value);
  if (result.success) throw new Error('expected the schema to reject the value');
  return formatZodIssues(result.error.issues);
}

describe('formatZodIssues', () => {
  it('uses code and params the client can translate', () => {
    const [issue] = codesFor(z.object({ engine: z.enum(['java', 'bedrock']) }), { engine: 'rust' });
    expect(issue.field).toBe('engine');
    expect(issue.code).toBe('VALIDATION_INVALID_VALUE');
    expect(typeof issue.message).toBe('string');
  });

  it('distinguishes string length from numeric bounds', () => {
    const [length] = codesFor(z.object({ password: z.string().min(8) }), { password: 'abc' });
    expect(length).toMatchObject({ field: 'password', code: 'VALIDATION_TOO_SHORT', params: { min: 8 } });

    const [lengthMax] = codesFor(z.object({ password: z.string().max(12) }), { password: 'abcdefghijklmnop' });
    expect(lengthMax).toMatchObject({ code: 'VALIDATION_TOO_LONG', params: { max: 12 } });

    // Numeric bounds must not be described in characters.
    const [bound] = codesFor(z.object({ memoryMb: z.number().min(512) }), { memoryMb: 256 });
    expect(bound).toMatchObject({ field: 'memoryMb', code: 'VALIDATION_TOO_SMALL', params: { min: 512 } });

    const [boundMax] = codesFor(z.object({ cpu: z.number().max(4) }), { cpu: 8 });
    expect(boundMax).toMatchObject({ code: 'VALIDATION_TOO_BIG', params: { max: 4 } });
  });

  it('keeps the field path for nested objects', () => {
    const issues = codesFor(
      z.object({ resources: z.object({ memoryMb: z.number().min(512) }) }),
      { resources: { memoryMb: 1 } },
    );
    expect(issues[0].field).toBe('resources.memoryMb');
  });
});

describe('validation translation catalog', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const localesDir = resolve(here, '../../../catalyst-frontend/src/i18n/locales');
  const locales = ['en', 'fr', 'ru', 'zh-CN'] as const;
  const catalogs = Object.fromEntries(
    locales.map((locale) => [
      locale,
      JSON.parse(readFileSync(resolve(localesDir, locale, 'validation.json'), 'utf8')) as Record<string, unknown>,
    ]),
  ) as Record<(typeof locales)[number], Record<string, unknown>>;

  it('maps every Zod issue code to a dedicated validation key', () => {
    const codes = Object.values(ZOD_ISSUE_TO_VALIDATION_CODE);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).not.toContain('VALIDATION_UNDEFINED');
    // Every code the formatter can emit is mapped from a Zod issue code.
    expect(Object.keys(ZOD_ISSUE_TO_VALIDATION_CODE).sort()).toEqual([
      'custom', 'invalid_element', 'invalid_format', 'invalid_key',
      'invalid_type', 'invalid_union', 'invalid_value', 'not_multiple_of',
      'too_big', 'too_small', 'unrecognized_keys',
    ]);
  });

  it('ships a non-empty translation for every validation code in every locale', () => {
    const required = [
      ...new Set([
        ...Object.values(ZOD_ISSUE_TO_VALIDATION_CODE),
        'VALIDATION_TOO_SHORT',
        'VALIDATION_TOO_LONG',
      ]),
    ];
    for (const locale of locales) {
      for (const code of required) {
        const value = catalogs[locale][code];
        expect(typeof value, `${locale}:${code}`).toBe('string');
        expect((value as string).trim().length, `${locale}:${code}`).toBeGreaterThan(0);
      }
    }
  });

  it('keeps placeholder sets identical across locales', () => {
    const placeholders = (value: string) => [...value.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(catalogs.en)) {
      const enValue = catalogs.en[key];
      if (typeof enValue !== 'string') continue;
      for (const locale of locales.slice(1)) {
        const value = catalogs[locale][key];
        expect(typeof value, `${locale}:${key}`).toBe('string');
        expect(placeholders(value as string), `${locale}:${key}`).toEqual(placeholders(enValue));
      }
    }
  });

  it('surfaces divisor and key-list params for the other Zod issue codes', () => {
    const multiple = codesFor(z.object({ step: z.number().multipleOf(5) }), { step: 7 });
    expect(multiple[0]).toMatchObject({ code: 'VALIDATION_NOT_MULTIPLE_OF', params: { divisor: 5 } });

    const strict = codesFor(z.object({ name: z.string() }).strict(), { name: 'a', extra: 1 });
    expect(strict[0]).toMatchObject({ code: 'VALIDATION_UNRECOGNIZED_KEYS', params: { keys: 'extra' } });
  });
});
