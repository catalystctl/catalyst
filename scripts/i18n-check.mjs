#!/usr/bin/env node
/**
 * Translation catalog checks.
 *
 * Policies:
 * - every catalog file (frontend namespaces + backend email catalogs) must be
 *   valid JSON with key parity: secondary locales may not define keys absent
 *   from `en`, and every `en` key must have a non-empty translation in every
 *   supported locale (the policy in AGENTS.md).
 * - backend error codes with no entry in `en/errors.json` are reported (a
 *   warning by default, an error with --strict).
 * - backend error messages with `{{placeholders}}` must have call sites that
 *   supply every placeholder.
 *
 * Usage: node scripts/i18n-check.mjs [--strict] [--root <repo root>]
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const primaryLocale = 'en';

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
const PLURAL_VARIANTS = ['zero', 'one', 'two', 'few', 'many', 'other'];
const baseKey = (key) => key.replace(PLURAL_SUFFIX, '');

/** Localized value for an English key, allowing plural-category fallbacks. */
function localeValue(entries, key) {
  if (entries.has(key)) return entries.get(key);
  if (PLURAL_SUFFIX.test(key)) {
    const base = baseKey(key);
    for (const variant of PLURAL_VARIANTS) {
      const candidate = `${base}_${variant}`;
      if (entries.has(candidate)) return entries.get(candidate);
    }
  }
  return undefined;
}

/** Whether the English catalog declares a locale key (directly or as a plural variant). */
function isKnownKey(primaryEntries, key) {
  if (primaryEntries.has(key)) return true;
  const match = PLURAL_SUFFIX.exec(key);
  if (!match) return false;
  const base = key.slice(0, -match[0].length);
  if (primaryEntries.has(base)) return true;
  return PLURAL_VARIANTS.some((variant) => primaryEntries.has(`${base}_${variant}`));
}

/** Flatten a catalog into dot-separated leaf keys. */
function flattenLeaves(value, prefix, entries) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      flattenLeaves(child, prefix ? `${prefix}.${key}` : key, entries);
    }
    return;
  }
  entries.set(prefix, value);
}

function readCatalogFile(filePath, label, problems) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  try {
    const entries = new Map();
    flattenLeaves(JSON.parse(raw), '', entries);
    return entries;
  } catch (error) {
    problems.push(`${label}: invalid JSON (${error.message})`);
    return null;
  }
}

/**
 * Check a locale directory: one JSON file per namespace (frontend) or a single
 * file per locale (backend email.json).
 */
function checkCatalogDirectory({ dir, label, singleFile, problems, warnings, log }) {
  if (!dir || !statOrNull(dir)) return { keys: 0 };
  const localeNames = readdirSync(dir).filter((entry) => statSync(path.join(dir, entry)).isDirectory());
  if (!localeNames.includes(primaryLocale)) {
    problems.push(`${label}: primary locale directory "${primaryLocale}" not found in ${dir}`);
    return { keys: 0 };
  }

  const catalogFiles = (locale) => {
    const localeDir = path.join(dir, locale);
    if (singleFile) return statOrNull(path.join(localeDir, singleFile)) ? [singleFile] : [];
    return readdirSync(localeDir).filter((file) => file.endsWith('.json'));
  };
  const namespaceOf = (file) => (singleFile ? 'email' : file.replace(/\.json$/, ''));

  // en: namespace -> Map<key, value>
  const primary = new Map();
  for (const file of catalogFiles(primaryLocale)) {
    const entries = readCatalogFile(path.join(dir, primaryLocale, file), `${primaryLocale}/${file}`, problems);
    if (entries) {
      primary.set(namespaceOf(file), entries);
      for (const [key, value] of entries) {
        if (typeof value === 'string' && value.trim() === '') {
          problems.push(`${label}/${primaryLocale}/${file}: key "${key}" has an empty ${primaryLocale} value`);
        }
      }
    }
  }
  const totalKeys = [...primary.values()].reduce((sum, entries) => sum + entries.size, 0);

  for (const locale of localeNames) {
    if (locale === primaryLocale) continue;
    const present = new Map();
    for (const file of catalogFiles(locale)) {
      const entries = readCatalogFile(path.join(dir, locale, file), `${label}/${locale}/${file}`, problems);
      if (entries) present.set(namespaceOf(file), entries);
    }
    // A locale must carry every namespace the source language has.
    for (const namespace of primary.keys()) {
      if (!present.has(namespace)) {
        problems.push(`${label}/${locale}: missing catalog for namespace "${namespace}"`);
      }
    }

    let translated = 0;
    let untranslated = 0;
    let empty = 0;

    for (const [namespace, primaryEntries] of primary) {
      const localeEntries = present.get(namespace) ?? new Map();
      for (const key of localeEntries.keys()) {
        if (!isKnownKey(primaryEntries, key)) {
          problems.push(`${label}/${locale}/${namespace}.json: key "${key}" does not exist in ${primaryLocale}`);
        }
      }
      for (const [key] of primaryEntries) {
        const value = localeValue(localeEntries, key);
        if (value === undefined) {
          untranslated += 1;
        } else if (typeof value !== 'string' || value.trim() === '') {
          empty += 1;
        } else {
          translated += 1;
        }
      }
    }

    const known = translated + untranslated + empty;
    const coverage = known === 0 ? 100 : Math.round((translated / known) * 100);
    log(
      `i18n: ${label ? `${label}/` : ''}${locale}: ${translated}/${known} keys translated (${coverage}%), ` +
        `${untranslated} missing, ${empty} empty`,
    );
    if (untranslated > 0) {
      problems.push(`${label}/${locale}: ${untranslated} untranslated key(s) (AGENTS.md requires 100%)`);
    }
    if (empty > 0) {
      problems.push(`${label}/${locale}: ${empty} empty translation value(s)`);
    }
  }

  return { keys: totalKeys };
}

function statOrNull(filePath) {
  try {
    statSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Replace comments with spaces, keeping every newline so offsets stay aligned. */
function stripComments(source) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < source.length) {
    const char = source[i];
    const next = source[i + 1];
    if (state === 'code') {
      if (char === '/' && next === '/') { state = 'line'; i += 2; continue; }
      if (char === '/' && next === '*') { state = 'block'; i += 2; continue; }
      if (char === '"' || char === "'" || char === '`') { state = char; out += char; i += 1; continue; }
      out += char; i += 1; continue;
    }
    if (state === 'line') {
      if (char === '\n') { state = 'code'; out += char; }
      i += 1; continue;
    }
    if (state === 'block') {
      if (char === '*' && next === '/') { state = 'code'; i += 2; continue; }
      if (char === '\n') out += '\n';
      i += 1; continue;
    }
    if (char === '\\') { out += char + (next ?? ''); i += 2; continue; }
    out += char;
    if (char === state) state = 'code';
    i += 1;
  }
  return out;
}

/** The expression the code reference belongs to. */
function enclosingExpression(source, start) {
  let depth = 0;
  for (let i = start; i < source.length && i - start < 4000; i += 1) {
    const char = source[i];
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') {
      depth -= 1;
      if (depth < 0) return source.slice(start, i + 1);
    } else if (char === ';' && depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start, Math.min(start + 4000, source.length));
}

/** The `params: {...}` object literal inside an expression, if any. */
function paramsObject(expression) {
  const match = /\bparams\s*:\s*/.exec(expression);
  if (!match) return undefined;
  const rest = expression.slice(match.index + match[0].length);
  if (/^undefined\b/.test(rest)) return undefined;
  if (rest[0] !== '{') return rest;
  let depth = 0;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '{') depth += 1;
    else if (rest[i] === '}') {
      depth -= 1;
      if (depth === 0) return rest.slice(0, i + 1);
    }
  }
  return rest;
}

function backendSources(dir, out = []) {
  if (!statOrNull(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'error-codes') continue;
      backendSources(full, out);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

export function i18nCheck(options = {}) {
  const {
    repoRoot = defaultRepoRoot,
    strict = false,
    log = console.log,
    warn = console.warn,
  } = options;
  const problems = [];
  const warnings = [];
  const frontendLocalesDir = path.join(repoRoot, 'catalyst-frontend/src/i18n/locales');
  const backendLocalesDir = path.join(repoRoot, 'catalyst-backend/src/i18n/locales');

  const frontend = checkCatalogDirectory({
    dir: frontendLocalesDir,
    label: '',
    singleFile: null,
    problems,
    warnings,
    log,
  });
  checkCatalogDirectory({
    dir: backendLocalesDir,
    label: 'backend',
    singleFile: 'email.json',
    problems,
    warnings,
    log,
  });

  const errorsCatalogFile = path.join(frontendLocalesDir, primaryLocale, 'errors.json');
  const errorsCatalog = statOrNull(errorsCatalogFile)
    ? readCatalogFile(errorsCatalogFile, `${primaryLocale}/errors.json`, problems) ?? new Map()
    : new Map();

  // Backend error codes with no frontend translation.
  const errorCodes = new Set();
  const errorCodesDir = path.join(repoRoot, 'catalyst-backend/src/lib/error-codes');
  try {
    for (const file of readdirSync(errorCodesDir)) {
      if (!file.endsWith('.ts') || file === 'index.ts') continue;
      const source = readFileSync(path.join(errorCodesDir, file), 'utf8');
      for (const match of source.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*:\s*"/gm)) {
        errorCodes.add(match[1]);
      }
    }
  } catch (error) {
    warnings.push(`could not read backend error codes from ${errorCodesDir}: ${error.message}`);
  }

  const untranslatedCodes = [...errorCodes].filter((code) => !errorsCatalog.has(code));
  if (untranslatedCodes.length > 0) {
    const message = `backend error codes without an en/errors.json entry: ${untranslatedCodes.join(', ')}`;
    if (strict) problems.push(message);
    else warnings.push(message);
  }

  // Backend error messages that interpolate values must receive params.
  const missingParams = [];
  try {
    for (const [code, value] of errorsCatalog) {
      if (typeof value !== 'string') continue;
      const placeholders = [...value.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
      if (placeholders.length === 0) continue;
      const occurrence = new RegExp(`(ErrorCodes\\.${code}\\b|["']${code}["'])`, 'g');
      const offenders = [];
      for (const file of backendSources(path.join(repoRoot, 'catalyst-backend/src'))) {
        const source = stripComments(readFileSync(file, 'utf8'));
        for (const match of source.matchAll(occurrence)) {
          const expression = enclosingExpression(source, match.index);
          const params = paramsObject(expression);
          const lineNumber = source.slice(0, match.index).split('\n').length;
          const where = `${path.relative(repoRoot, file)}:${lineNumber}`;
          if (params === undefined) {
            offenders.push(`${where} (no params)`);
          } else if (params.startsWith('{') && !params.includes('...')) {
            const missing = placeholders.filter(
              (name) => !new RegExp(`\\b${name}\\b\\s*(?=[:,}])`).test(params),
            );
            if (missing.length > 0) offenders.push(`${where} (missing ${missing.join(', ')})`);
          }
        }
      }
      if (offenders.length > 0) missingParams.push(`${code} — ${offenders.join(', ')}`);
    }
  } catch (error) {
    warnings.push(`could not scan backend sources for error params: ${error.message}`);
  }

  if (missingParams.length > 0) {
    problems.push(
      `backend error messages interpolate values these call sites do not send: ${missingParams.join('; ')}`,
    );
  }

  return {
    problems,
    warnings,
    totalKeys: frontend.keys,
    localeCount: statOrNull(frontendLocalesDir)
      ? readdirSync(frontendLocalesDir).filter((entry) => statSync(path.join(frontendLocalesDir, entry)).isDirectory()).length
      : 0,
  };
}

function parseCliArgs(argv) {
  const options = { strict: false, root: defaultRepoRoot };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--strict') options.strict = true;
    else if (argv[i] === '--root' && argv[i + 1]) {
      options.root = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const options = parseCliArgs(process.argv.slice(2));
  const result = i18nCheck({
    repoRoot: options.root,
    strict: options.strict,
  });
  for (const warning of result.warnings) console.warn(`i18n: warning: ${warning}`);
  if (result.problems.length > 0) {
    console.error(`i18n: ${result.problems.length} problem(s) found:`);
    for (const problem of result.problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(`i18n: ok (${result.localeCount} locales, ${result.totalKeys} keys in ${primaryLocale})`);
}
