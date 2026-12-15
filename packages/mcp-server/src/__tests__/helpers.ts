import type { JsonSchema } from '../catalog.js';

function sampleString(schema: JsonSchema, key: string): string {
  if (typeof schema.pattern === 'string') {
    if (schema.pattern === '^[0-7]{3,4}$') return '644';
    if (schema.pattern.includes('0-9a-fA-F')) return 'a'.repeat(64);
    if (schema.pattern.includes("a-zA-Z0-9\\-_ .()&'")) return 'my-server';
    return 'valid';
  }
  if (schema.format === 'email') return 'user@example.com';
  if (schema.format === 'uri' || schema.format === 'url') return 'https://example.test/file';
  if (key === 'path' || key === 'from' || key === 'to') return '/server.properties';
  const min = typeof schema.minLength === 'number' ? schema.minLength : 1;
  const max = typeof schema.maxLength === 'number' ? schema.maxLength : min;
  const length = Math.min(Math.max(min, 1), max);
  return 'x'.repeat(length);
}

function sampleValue(schema: JsonSchema, key: string): unknown {
  if (schema['x-catalyst-coerce-string'] === true) return 'value';
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if (Array.isArray(schema.anyOf)) {
    const first = (schema.anyOf as JsonSchema[]).find((variant) => variant.type !== 'null') ?? schema.anyOf[0];
    return sampleValue(first as JsonSchema, key);
  }
  const type = Array.isArray(schema.type)
    ? (schema.type as string[]).find((entry) => entry !== 'null')
    : schema.type;
  switch (type) {
    case 'string':
      return sampleString(schema, key);
    case 'integer':
    case 'number': {
      const min = typeof schema.minimum === 'number' ? schema.minimum : 1;
      const max = typeof schema.maximum === 'number' ? schema.maximum : min;
      return Math.min(Math.max(min, 0), max);
    }
    case 'boolean':
      return true;
    case 'null':
      return null;
    case 'array': {
      const itemSchema = (schema.items as JsonSchema) ?? {};
      const minItems = typeof schema.minItems === 'number' ? schema.minItems : 1;
      return Array.from({ length: Math.max(minItems, 1) }, () => sampleValue(itemSchema, key));
    }
    case 'object': {
      const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
      const keys = Object.keys(properties);
      if (keys.length > 0) {
        const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
        const out: Record<string, unknown> = {};
        for (const propKey of keys) {
          if (required.has(propKey)) out[propKey] = sampleValue(properties[propKey], propKey);
        }
        return out;
      }
      const additional = schema.additionalProperties;
      if (additional && typeof additional === 'object') {
        return { VAR_ONE: sampleValue(additional as JsonSchema, 'VAR_ONE') };
      }
      return {};
    }
    default:
      return 'value';
  }
}

/** Build valid tool arguments covering every required property. */
export function sampleArgs(inputSchema: JsonSchema): Record<string, unknown> {
  const properties = (inputSchema.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set(Array.isArray(inputSchema.required) ? (inputSchema.required as string[]) : []);
  const args: Record<string, unknown> = {};
  for (const key of Object.keys(properties)) {
    if (required.has(key)) args[key] = sampleValue(properties[key], key);
  }
  return args;
}
