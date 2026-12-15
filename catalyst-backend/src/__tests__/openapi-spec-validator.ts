/**
 * Minimal JSON Schema validator for the subset api/openapi.json uses.
 * Shared by contract tests that validate live responses against the spec.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Json = Record<string, any>;

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const REPO_ROOT = resolve(HERE, '../../..');

export const SPEC: Json = JSON.parse(readFileSync(resolve(REPO_ROOT, 'api/openapi.json'), 'utf8'));

export function resolveRef(value: any): any {
  if (!value || typeof value !== 'object' || !value.$ref) return value;
  const ref = String(value.$ref);
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref: ${ref}`);
  const resolved = ref
    .slice(2)
    .split('/')
    .reduce((node: any, key: string) => node?.[key], SPEC);
  return resolved ?? resolveRef(resolved);
}

/** Validate `value` against a schema from the published spec; returns violations. */
export function validate(value: unknown, schema: any, where = '$'): string[] {
  const resolved = resolveRef(schema);
  if (!resolved || typeof resolved !== 'object') return [`${where}: schema does not resolve`];
  if (resolved.const !== undefined && value !== resolved.const) return [`${where}: expected const ${JSON.stringify(resolved.const)}`];
  if (Array.isArray(resolved.enum) && !resolved.enum.includes(value)) return [`${where}: ${JSON.stringify(value)} is not one of ${resolved.enum.join(', ')}`];

  const types: string[] = Array.isArray(resolved.type) ? resolved.type : resolved.type ? [resolved.type] : [];
  if (types.length > 0) {
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
    const matches = types.some((type) => type === actual || (type === 'number' && actual === 'integer'));
    if (!matches) return [`${where}: expected ${types.join('|')}, got ${actual}`];
  }

  const out: string[] = [];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const properties = (resolved.properties ?? {}) as Record<string, unknown>;
    for (const key of resolved.required ?? []) if (!(key in (value as object))) out.push(`${where}: missing required key "${key}"`);
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const child = properties[key];
      if (!child) {
        if (resolved.additionalProperties === false) out.push(`${where}: key "${key}" is not declared`);
        else if (resolved.additionalProperties && typeof resolved.additionalProperties === 'object') out.push(...validate(entry, resolved.additionalProperties, `${where}.${key}`));
        continue;
      }
      out.push(...validate(entry, child, `${where}.${key}`));
    }
  }
  if (Array.isArray(value) && resolved.items) value.forEach((entry, index) => out.push(...validate(entry, resolved.items, `${where}[${index}]`)));
  if (typeof value === 'string') {
    if (typeof resolved.minLength === 'number' && value.length < resolved.minLength) out.push(`${where}: shorter than minLength ${resolved.minLength}`);
    if (typeof resolved.maxLength === 'number' && value.length > resolved.maxLength) out.push(`${where}: longer than maxLength ${resolved.maxLength}`);
    if (typeof resolved.pattern === 'string' && !new RegExp(resolved.pattern).test(value)) out.push(`${where}: does not match ${resolved.pattern}`);
  }
  if (typeof value === 'number') {
    if (typeof resolved.minimum === 'number' && value < resolved.minimum) out.push(`${where}: below minimum ${resolved.minimum}`);
    if (typeof resolved.maximum === 'number' && value > resolved.maximum) out.push(`${where}: above maximum ${resolved.maximum}`);
  }
  if (resolved.allOf) for (const part of resolved.allOf) out.push(...validate(value, part, where));
  if (resolved.anyOf && !resolved.anyOf.some((option: any) => validate(value, option, where).length === 0)) out.push(`${where}: matches no anyOf branch`);
  if (resolved.oneOf && resolved.oneOf.filter((option: any) => validate(value, option, where).length === 0).length !== 1) out.push(`${where}: matches no single oneOf branch`);
  return out;
}

/** Schema for an operation response, resolved from api/openapi.json. */
export function responseSchema(method: string, pathTemplate: string, status: number | string): { mediaType: string; schema: any } {
  const operation = SPEC.paths?.[pathTemplate]?.[method.toLowerCase()];
  if (!operation) throw new Error(`No spec operation for ${method.toUpperCase()} ${pathTemplate}`);
  const raw = operation.responses?.[String(status)];
  if (!raw) throw new Error(`No ${status} response documented for ${method.toUpperCase()} ${pathTemplate}`);
  const response = resolveRef(raw);
  const content = response.content ?? {};
  const mediaType = Object.keys(content)[0];
  if (!mediaType) throw new Error(`No content schema for ${method.toUpperCase()} ${pathTemplate} ${status}`);
  return { mediaType, schema: content[mediaType].schema };
}
