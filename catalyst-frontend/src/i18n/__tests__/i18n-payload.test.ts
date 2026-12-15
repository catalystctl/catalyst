/**
 * F5 — the initial i18n payload must not ship all four locales' `common` /
 * `errors` catalogs. English fallback + synchronously-needed `validation`
 * stay bundled; inactive languages are loaded by the lazy backend.
 */
import { describe, it, expect } from 'vitest';
import i18n from '../index';

describe('i18n initial payload (F5)', () => {
  it('bundles English common/errors as the fallback, not fr/ru/zh common/errors', () => {
    const resources = (i18n.options.resources ?? {}) as Record<string, Record<string, unknown>>;
    expect(resources.en?.common).toBeDefined();
    expect(resources.en?.errors).toBeDefined();
    for (const locale of ['fr', 'ru', 'zh-CN']) {
      expect(resources[locale]?.common, `${locale} common must be lazy`).toBeUndefined();
      expect(resources[locale]?.errors, `${locale} errors must be lazy`).toBeUndefined();
    }
  });

  it('keeps the validation catalog synchronous for every supported locale', () => {
    const resources = (i18n.options.resources ?? {}) as Record<string, Record<string, unknown>>;
    for (const locale of ['en', 'fr', 'ru', 'zh-CN']) {
      expect(resources[locale]?.validation, `${locale} validation`).toBeDefined();
    }
  });
});
