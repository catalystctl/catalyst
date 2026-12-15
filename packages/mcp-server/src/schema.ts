import { z } from 'zod';

/** Minimal JSON Schema subset used by the catalog's input schemas. */
export type JsonSchema = Record<string, unknown>;

const COERCE_FLAG = 'x-catalyst-coerce-string';
const MAX_LENGTH_FLAG = 'x-catalyst-max-length';

/**
 * Convert the catalog's JSON Schema input into a Zod schema so the MCP SDK can
 * advertise and validate the same contract the panel receives.
 *
 * The catalog schema is the single source of truth; this converter only needs
 * the keywords the catalog actually uses (type, enum, format, bounds, pattern,
 * items, properties/required/additionalProperties, anyOf, and the
 * `x-catalyst-coerce-string` extension for environment maps).
 */
export function jsonSchemaToZod(schema: JsonSchema): z.ZodTypeAny {
  if (schema[COERCE_FLAG] === true) {
    const maxLength = typeof schema[MAX_LENGTH_FLAG] === 'number' ? (schema[MAX_LENGTH_FLAG] as number) : undefined;
    const target = maxLength === undefined ? z.string() : z.string().max(maxLength);
    let coerced = z
      .union([z.string(), z.number(), z.boolean(), z.null()])
      .transform((value) => (value === null ? '' : String(value)))
      .pipe(target);
    if (typeof schema.description === 'string') coerced = coerced.describe(schema.description);
    return coerced;
  }

  if (Array.isArray(schema.anyOf)) {
    const variants = (schema.anyOf as JsonSchema[]).map((variant) => jsonSchemaToZod(variant));
    let union: z.ZodTypeAny =
      variants.length === 1
        ? variants[0]
        : z.union(variants as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]);
    if (typeof schema.description === 'string') union = union.describe(schema.description);
    return union;
  }

  const type = schema.type;
  let result: z.ZodTypeAny;

  if (Array.isArray(type)) {
    const variants = (type as string[]).map((entry) =>
      jsonSchemaToZod({ ...schema, type: entry, description: undefined }),
    );
    result =
      variants.length === 1
        ? variants[0]
        : z.union(variants as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]);
  } else {
    switch (type) {
      case 'string': {
        if (Array.isArray(schema.enum)) {
          result = z.enum(schema.enum as [string, ...string[]]);
          break;
        }
        let str = z.string();
        if (typeof schema.minLength === 'number') str = str.min(schema.minLength);
        if (typeof schema.maxLength === 'number') str = str.max(schema.maxLength);
        if (typeof schema.pattern === 'string') str = str.regex(new RegExp(schema.pattern));
        if (schema.format === 'email') str = str.email();
        else if (schema.format === 'uri' || schema.format === 'url') str = str.url();
        result = str;
        break;
      }
      case 'integer': {
        let num = z.number().int();
        if (typeof schema.minimum === 'number') num = num.min(schema.minimum);
        if (typeof schema.maximum === 'number') num = num.max(schema.maximum);
        result = num;
        break;
      }
      case 'number': {
        let num = z.number();
        if (typeof schema.minimum === 'number') num = num.min(schema.minimum);
        if (typeof schema.maximum === 'number') num = num.max(schema.maximum);
        result = num;
        break;
      }
      case 'boolean':
        result = z.boolean();
        break;
      case 'null':
        result = z.null();
        break;
      case 'array': {
        let arr = z.array(schema.items ? jsonSchemaToZod(schema.items as JsonSchema) : z.unknown());
        if (typeof schema.minItems === 'number') arr = arr.min(schema.minItems);
        if (typeof schema.maxItems === 'number') arr = arr.max(schema.maxItems);
        result = arr;
        break;
      }
      case 'object': {
        const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
        const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
        const additional = schema.additionalProperties;
        const keys = Object.keys(properties);
        if (keys.length > 0) {
          const shape: Record<string, z.ZodTypeAny> = {};
          for (const [key, propSchema] of Object.entries(properties)) {
            const field = jsonSchemaToZod(propSchema);
            shape[key] = required.has(key) ? field : field.optional();
          }
          if (additional === true) {
            result = z.object(shape).passthrough();
          } else if (additional && typeof additional === 'object') {
            result = z.object(shape).catchall(jsonSchemaToZod(additional as JsonSchema));
          } else {
            result = z.strictObject(shape);
          }
        } else if (additional && typeof additional === 'object') {
          result = z.record(z.string(), jsonSchemaToZod(additional as JsonSchema));
        } else if (additional === true) {
          result = z.record(z.string(), z.unknown());
        } else {
          result = z.strictObject({});
        }
        break;
      }
      default:
        result = z.unknown();
    }
  }

  if (typeof schema.description === 'string') result = result.describe(schema.description);
  return result;
}
