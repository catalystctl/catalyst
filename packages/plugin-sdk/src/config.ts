import { z } from 'zod';

export interface ConfigFieldDef {
  type: 'string' | 'number' | 'boolean' | 'select' | 'text' | 'password' | 'object' | 'array';
  default?: any;
  description?: string;
  required?: boolean;
  enum?: any[];
  min?: number;
  max?: number;
  options?: { label: string; value: string | number }[];
}

export function defineConfig<T extends Record<string, ConfigFieldDef>>(schema: T) {
  return schema;
}

export function configField(def: ConfigFieldDef): ConfigFieldDef {
  return def;
}

/** Build the unbounded base schema for one field definition. */
function baseSchema(def: ConfigFieldDef): z.ZodTypeAny {
  switch (def.type) {
    case 'string':
    case 'text':
    case 'password': {
      let schema = z.string();
      if (def.min !== undefined) schema = schema.min(def.min);
      if (def.max !== undefined) schema = schema.max(def.max);
      return schema;
    }
    case 'number': {
      let schema = z.number();
      if (def.min !== undefined) schema = schema.min(def.min);
      if (def.max !== undefined) schema = schema.max(def.max);
      return schema;
    }
    case 'boolean':
      return z.boolean();
    case 'select': {
      const rawValues = def.enum ?? def.options?.map((option) => option.value);
      const values = rawValues ? [...new Set(rawValues)] : [];
      if (values.length === 0) return z.string();
      if (values.every((value) => typeof value === 'string')) {
        return z.enum(values as [string, ...string[]]);
      }
      const literals = values.map((value) => z.literal(value as string | number));
      return literals.length === 1 ? literals[0] : z.union(literals as [z.ZodLiteral<any>, z.ZodLiteral<any>, ...z.ZodLiteral<any>[]]);
    }
    case 'object':
      return z.record(z.string(), z.any());
    case 'array':
      return z.array(z.any());
    default:
      return z.any();
  }
}

export function createConfigSchema(definitions: Record<string, ConfigFieldDef>): z.ZodObject<any> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, def] of Object.entries(definitions)) {
    // Bounds must be applied to the base schema — ZodDefault/ZodOptional have
    // no .min()/.max(), so wrapping first threw TypeError.
    let schema = baseSchema(def);
    if (def.default !== undefined) {
      schema = schema.default(def.default);
    } else if (!def.required) {
      schema = schema.optional();
    }
    shape[key] = schema;
  }
  return z.object(shape);
}
