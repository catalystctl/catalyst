import { describe, expect, it } from 'vitest';
import { MCP_TOOL_CATALOG } from '../catalog.generated.js';
import {
  serverCreateSchema,
  serverNameSchema,
  serverUpdateSchema,
} from '../../lib/validation.js';
import { getMcpTool } from '../tools.js';

interface CatalogProperty {
  pattern?: string;
  maximum?: number;
  type?: string;
  additionalProperties?: {
    anyOf?: Array<{ type?: string; maxLength?: number }>;
  };
}

function createServerProperties(): Record<string, CatalogProperty> {
  const tool = MCP_TOOL_CATALOG.find((entry) => entry.name === 'create_server')!;
  const schema = tool.inputSchema as unknown as { properties: Record<string, CatalogProperty> };
  return schema.properties;
}

const baseCreate = {
  templateId: 'template-1',
  nodeId: 'node-1',
  locationId: 'location-1',
  primaryPort: 25565,
  allocatedMemoryMb: 2048,
  allocatedCpuCores: 2,
  allocatedDiskMb: 10240,
};

describe('MCP catalog schemas stay in step with panel REST validation', () => {
  it('uses the same server-name charset as serverNameSchema', () => {
    const pattern = createServerProperties().name.pattern!;
    expect(pattern).toBeTruthy();
    const regex = new RegExp(pattern);
    for (const name of ['My Server (1)', "Bob's Server", 'srv_1.2-a&b']) {
      expect(regex.test(name), name).toBe(true);
      expect(serverNameSchema.safeParse(name).success, name).toBe(true);
      expect(serverCreateSchema.safeParse({ ...baseCreate, name }).success, name).toBe(true);
    }
    for (const name of ['bad/name', 'emoji😀', 'semi;colon']) {
      expect(regex.test(name), name).toBe(false);
      expect(serverNameSchema.safeParse(name).success, name).toBe(false);
      expect(serverCreateSchema.safeParse({ ...baseCreate, name }).success, name).toBe(false);
    }
  });

  it('caps databaseAllocation at the REST limit of 1024', () => {
    expect(createServerProperties().databaseAllocation.maximum).toBe(1024);
    expect(serverCreateSchema.safeParse({ ...baseCreate, name: 'srv', databaseAllocation: 1024 }).success).toBe(true);
    expect(serverCreateSchema.safeParse({ ...baseCreate, name: 'srv', databaseAllocation: 1025 }).success).toBe(false);
  });

  it('accepts scalar environment values and matches the 4096-char cap', () => {
    const environment = createServerProperties().environment;
    const variants = environment.additionalProperties?.anyOf ?? [];
    expect(variants.map((variant) => variant.type)).toEqual(
      expect.arrayContaining(['string', 'number', 'boolean', 'null']),
    );
    expect(variants.find((variant) => variant.type === 'string')?.maxLength).toBe(4096);

    const rest = serverCreateSchema.parse({
      ...baseCreate,
      name: 'srv',
      environment: { MAX_PLAYERS: 20, EULA: true, EMPTY: null, NAME: 'world' },
    });
    expect(rest.environment).toEqual({ MAX_PLAYERS: '20', EULA: 'true', EMPTY: '', NAME: 'world' });
    expect(serverUpdateSchema.safeParse({ environment: { SEED: 'x'.repeat(4097) } }).success).toBe(false);
    expect(serverUpdateSchema.safeParse({ environment: { SEED: '' } }).success).toBe(true);
  });

  it('exposes the same request plan as the catalog through getMcpTool', () => {
    expect(getMcpTool('create_file_or_directory')!.inputSchema).toMatchObject({
      required: expect.arrayContaining(['path', 'isDirectory']),
    });
  });
});
