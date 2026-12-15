/**
 * Backend side of the shared panel <-> agent WebSocket wire contract.
 *
 * The schema + fixtures live in tests/shared/ and are consumed by both this
 * Vitest suite and catalyst-agent's cargo test. Besides validating the
 * fixtures, this suite feeds the backend's real message builders through the
 * schema so a renamed or dropped field fails on the producing side too.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildServerStartMessage } from '../services/start-message.js';
import { buildInstallCommand } from '../services/server-install.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHARED = path.resolve(HERE, '../../../tests/shared');

interface FieldRule {
  const?: unknown;
}
type PropertyRule = string | string[] | FieldRule;
interface MessageSchema {
  direction: 'backend->agent' | 'agent->backend';
  required: string[];
  properties: Record<string, PropertyRule>;
}
interface ProtocolSchema {
  schema_version: number;
  messages: Record<string, MessageSchema>;
}
interface Fixture {
  name: string;
  direction: string;
  message: Record<string, unknown>;
}

const schema = JSON.parse(readFileSync(path.join(SHARED, 'agent-ws-protocol.json'), 'utf8')) as ProtocolSchema;
const { fixtures } = JSON.parse(readFileSync(path.join(SHARED, 'agent-ws-fixtures.json'), 'utf8')) as {
  fixtures: Fixture[];
};

function jsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function validateMessage(type: string, message: Record<string, unknown>): void {
  const spec = schema.messages[type];
  if (!spec) throw new Error(`unknown protocol message type "${type}"`);
  for (const field of spec.required) {
    if (!(field in message) || message[field] === undefined) {
      throw new Error(`${type}: missing required field "${field}"`);
    }
  }
  for (const [field, rule] of Object.entries(spec.properties)) {
    if (!(field in message) || message[field] === undefined) continue;
    const value = message[field];
    if (typeof rule === 'object' && !Array.isArray(rule) && 'const' in rule) {
      if (value !== rule.const) {
        throw new Error(`${type}.${field}: expected const ${JSON.stringify(rule.const)}, got ${JSON.stringify(value)}`);
      }
      continue;
    }
    const allowed = Array.isArray(rule) ? rule : [rule as string];
    if (!allowed.includes(jsonType(value))) {
      throw new Error(`${type}.${field}: expected ${allowed.join('|')}, got ${jsonType(value)}`);
    }
  }
}

const template = {
  name: 'Paper',
  image: 'itzg/minecraft-server:latest',
  startup: 'java -jar server.jar',
  stopCommand: 'stop',
  sendSignalTo: 'SIGTERM',
  variables: [],
};

const serverRow = {
  id: 'srv_contract',
  uuid: '11111111-2222-3333-4444-555555555555',
  name: 'Contract Server',
  nodeId: 'node_1',
  allocatedMemoryMb: 2048,
  allocatedCpuCores: 2,
  allocatedDiskMb: 10240,
  allocatedSwapMb: 0,
  ioWeight: 500,
  cpuAffinity: null,
  primaryPort: 25565,
  primaryIp: null,
  networkMode: 'bridge',
  portBindings: { 25565: 25565 },
  environment: { SERVER_PORT: '25565' },
  startupCommand: null,
  template,
  node: { serverDataDir: '/var/lib/catalyst/servers', publicAddress: '203.0.113.1' },
};

describe('panel <-> agent WebSocket protocol contract', () => {
  it('validates every shared fixture against the shared schema', () => {
    expect(schema.schema_version).toBe(1);
    for (const fixture of fixtures) {
      const type = fixture.message.type;
      expect(typeof type).toBe('string');
      const spec = schema.messages[type as string];
      expect(spec, `${fixture.name}: no schema for type ${String(type)}`).toBeTruthy();
      expect(fixture.direction).toBe(spec.direction);
      expect(() => validateMessage(type as string, fixture.message)).not.toThrow();
    }
  });

  it('fixtures cover every declared message type', () => {
    const fixtureTypes = new Set(fixtures.map((fixture) => fixture.message.type));
    for (const type of Object.keys(schema.messages)) {
      expect(fixtureTypes.has(type), `schema message "${type}" has no fixture`).toBe(true);
    }
    expect(fixtureTypes.size).toBe(Object.keys(schema.messages).length);
  });

  it('rejects malformed messages (missing field, wrong type, unknown type)', () => {
    const start = fixtures.find((f) => f.message.type === 'start_server')!.message;
    expect(() => validateMessage('start_server', { ...start, serverUuid: undefined })).toThrow(/serverUuid/);
    expect(() => validateMessage('start_server', { ...start, allocatedMemoryMb: '2048' })).toThrow(/allocatedMemoryMb/);
    expect(() => validateMessage('not_a_message', {})).toThrow(/unknown protocol message/);
  });

  it('backend start/restart builders emit schema-valid messages', () => {
    for (const type of ['start_server', 'restart_server'] as const) {
      const { message } = buildServerStartMessage({
        type,
        server: serverRow,
        autoRestart: { enabled: true, delay: 10, maxRestarts: 5, windowSecs: 60 },
      });
      validateMessage(type, message);
      expect(message.type).toBe(type);
      expect(message.serverId).toBe(serverRow.id);
      expect(message.serverUuid).toBe(serverRow.uuid);
    }
  });

  it('backend install/reinstall/rebuild builder emits schema-valid messages', () => {
    for (const type of ['install_server', 'reinstall_server', 'rebuild_server'] as const) {
      const { command } = buildInstallCommand(serverRow, type, {
        trust: 'admin',
        pullLatestImage: type !== 'install_server',
      });
      validateMessage(type, command);
      expect(command.type).toBe(type);
      if (type !== 'install_server') expect(command.pullLatestImage).toBe(true);
    }
  });

  it('backend-literal messages match their fixtures on required fields', () => {
    for (const type of [
      'stop_server',
      'kill_server',
      'delete_server',
      'create_backup',
      'restore_backup',
      'delete_backup',
      'server_control',
      'console_input',
      'request_immediate_stats',
    ]) {
      const fixture = fixtures.find((f) => f.message.type === type);
      expect(fixture, `fixture missing for ${type}`).toBeTruthy();
      validateMessage(type, fixture!.message);
    }
  });
});
