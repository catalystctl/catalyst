import { describe, expect, it } from 'vitest';
import { MCP_CATALOG, getCatalogTool } from '../catalog.js';
import { jsonSchemaToZod } from '../schema.js';

function schemaFor(name: string) {
  return jsonSchemaToZod(getCatalogTool(name)!.inputSchema);
}

describe('catalog input schema fixes', () => {
  it('rejects server names outside the panel charset and caps lengths', () => {
    const create = schemaFor('create_server');
    const base = {
      templateId: 't',
      nodeId: 'n',
      locationId: 'l',
      primaryPort: 25565,
      allocatedMemoryMb: 1024,
      allocatedCpuCores: 1,
      allocatedDiskMb: 1024,
    };
    expect(create.safeParse({ ...base, name: 'My Server (1)' }).success).toBe(true);
    expect(create.safeParse({ ...base, name: 'bad/name' }).success).toBe(false);
    expect(create.safeParse({ ...base, name: 'a'.repeat(101) }).success).toBe(false);
  });

  it('caps databaseAllocation at the backend limit of 1024', () => {
    const create = schemaFor('create_server');
    const base = {
      name: 'srv',
      templateId: 't',
      nodeId: 'n',
      locationId: 'l',
      primaryPort: 25565,
      allocatedMemoryMb: 1024,
      allocatedCpuCores: 1,
      allocatedDiskMb: 1024,
    };
    expect(create.safeParse({ ...base, databaseAllocation: 1024 }).success).toBe(true);
    expect(create.safeParse({ ...base, databaseAllocation: 1025 }).success).toBe(false);
  });

  it('accepts scalar environment/variables values and coerces them to strings', () => {
    const create = schemaFor('create_server');
    const parsed = create.parse({
      name: 'srv',
      templateId: 't',
      nodeId: 'n',
      locationId: 'l',
      primaryPort: 25565,
      allocatedMemoryMb: 1024,
      allocatedCpuCores: 1,
      allocatedDiskMb: 1024,
      environment: { MAX_PLAYERS: 20, EULA: true, EMPTY: null, NAME: 'world' },
    }) as { environment: Record<string, string> };
    expect(parsed.environment).toEqual({ MAX_PLAYERS: '20', EULA: 'true', EMPTY: '', NAME: 'world' });

    const variables = schemaFor('update_server_variables');
    const parsedVars = variables.parse({ serverId: 's1', variables: { MAX_PLAYERS: 20 } }) as {
      variables: Record<string, string>;
    };
    expect(parsedVars.variables).toEqual({ MAX_PLAYERS: '20' });
    expect(
      variables.safeParse({ serverId: 's1', variables: { LONG: 'x'.repeat(4097) } }).success,
    ).toBe(false);
  });

  it('converts numeric enums, arrays, nullable fields and nested objects', () => {
    const schema = jsonSchemaToZod({
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['a', 'b'] },
        n: { type: 'integer', minimum: 1, maximum: 5 },
        tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
        maybe: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        nested: {
          type: 'object',
          properties: { mode: { type: 'string', enum: ['none', 'users'] } },
          required: ['mode'],
          additionalProperties: false,
        },
      },
      required: ['mode', 'n'],
      additionalProperties: false,
    });
    expect(schema.safeParse({ mode: 'a', n: 3 }).success).toBe(true);
    expect(schema.safeParse({ mode: 'c', n: 3 }).success).toBe(false);
    expect(schema.safeParse({ mode: 'a', n: 9 }).success).toBe(false);
    expect(schema.safeParse({ mode: 'a', n: 3, tags: [] }).success).toBe(false);
    expect(schema.safeParse({ mode: 'a', n: 3, maybe: null }).success).toBe(true);
    expect(schema.safeParse({ mode: 'a', n: 3, nested: { mode: 'users' } }).success).toBe(true);
    expect(schema.safeParse({ mode: 'a', n: 3, extra: true }).success).toBe(false);
  });

  it('every catalog input schema converts to a usable Zod object', () => {
    for (const tool of MCP_CATALOG) {
      const schema = jsonSchemaToZod(tool.inputSchema);
      expect(typeof schema.safeParse, tool.name).toBe('function');
    }
  });
});
