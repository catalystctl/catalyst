/**
 * Audit-log SSE fan-out: createAuditLog must keep pushing the admin event,
 * additionally push a user-scoped `audit_log_created` to the acting user's
 * global subscriber, and (for server-scoped rows) route a server-scoped
 * `server_activity_changed` event to that server's clients.
 */
import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { nanoid } from 'nanoid';
import { prisma } from '../db.js';
import { createAuditLog } from '../middleware/audit.js';
import { setWsGateway } from '../websocket/gateway.js';

const captures = {
  admin: [] as Array<{ eventType: string; data: Record<string, unknown> }>,
  global: [] as Array<{ eventType: string; data: Record<string, unknown> }>,
  routed: [] as Array<{ serverId: string; message: Record<string, unknown> }>,
};

let userId = '';
const usedActions: string[] = [];

beforeAll(async () => {
  setWsGateway({
    pushToAdminSubscribers: (eventType: string, data: Record<string, unknown>) => {
      captures.admin.push({ eventType, data });
    },
    pushToGlobalSubscribers: async (eventType: string, data: Record<string, unknown>) => {
      captures.global.push({ eventType, data });
    },
    routeToClients: async (serverId: string, message: Record<string, unknown>) => {
      captures.routed.push({ serverId, message });
    },
  } as never);

  const user = await prisma.user.create({
    data: {
      email: `sse-audit-${nanoid(8)}@example.com`,
      username: `sseaudit${nanoid(6)}`,
      name: 'SSE Audit User',
      emailVerified: true,
    },
  });
  userId = user.id;
});

beforeEach(() => {
  captures.admin.length = 0;
  captures.global.length = 0;
  captures.routed.length = 0;
});

afterAll(async () => {
  setWsGateway(null as never);
  if (usedActions.length) {
    await prisma.auditLog.deleteMany({ where: { action: { in: usedActions } } }).catch(() => {});
  }
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
});

describe('createAuditLog SSE fan-out', () => {
  it('pushes audit_log_created to the acting user global stream and the admin stream', async () => {
    const action = `sse_test_user_${nanoid(8)}`;
    usedActions.push(action);

    await createAuditLog(userId, {
      action,
      resource: 'user',
      resourceId: userId,
      details: { label: 'audit fanout' },
    });

    const adminPush = captures.admin.find(
      (p) => p.eventType === 'audit_log_created' && p.data.action === action,
    );
    expect(adminPush, 'expected the admin audit_log_created push').toBeTruthy();
    expect(adminPush!.data).toMatchObject({
      type: 'audit_log_created',
      action,
      userId,
      resource: 'user',
      resourceId: userId,
    });

    const globalPush = captures.global.find(
      (p) => p.eventType === 'audit_log_created' && p.data.action === action,
    );
    expect(globalPush, 'expected the user-scoped global push').toBeTruthy();
    expect(globalPush!.data).toMatchObject({
      type: 'audit_log_created',
      action,
      userId,
      resource: 'user',
      resourceId: userId,
    });
    expect(typeof globalPush!.data.id).toBe('string');
    expect(typeof globalPush!.data.timestamp).toBe('string');

    expect(captures.routed).toHaveLength(0);
  });

  it('routes server_activity_changed for a server-scoped audit row', async () => {
    const action = `sse_test_server_${nanoid(8)}`;
    const serverId = `srv-${nanoid(8)}`;
    usedActions.push(action);

    await createAuditLog(userId, {
      action,
      resource: 'server',
      resourceId: serverId,
      details: { serverName: 'Test Server' },
    });

    const globalPush = captures.global.find(
      (p) => p.eventType === 'audit_log_created' && p.data.action === action,
    );
    expect(globalPush, 'expected the user-scoped global push').toBeTruthy();
    expect(globalPush!.data).toMatchObject({
      type: 'audit_log_created',
      action,
      userId,
      resource: 'server',
      resourceId: serverId,
    });

    const routed = captures.routed.find(
      (r) => r.serverId === serverId && r.message.type === 'server_activity_changed',
    );
    expect(routed, 'expected a server_activity_changed routeToClients call').toBeTruthy();
    expect(routed!.message).toMatchObject({
      type: 'server_activity_changed',
      serverId,
    });
    expect(typeof routed!.message.timestamp).toBe('string');
  });

  it('does not broadcast a user-scoped global event when the row has no userId', async () => {
    const action = `sse_test_anon_${nanoid(8)}`;
    usedActions.push(action);

    await createAuditLog(null, {
      action,
      resource: 'auth',
      details: { outcome: 'failure' },
    });

    const adminPush = captures.admin.find(
      (p) => p.eventType === 'audit_log_created' && p.data.action === action,
    );
    expect(adminPush, 'admin stream still receives the audit event').toBeTruthy();
    expect(adminPush!.data.userId).toBeNull();

    expect(
      captures.global.find(
        (p) => p.eventType === 'audit_log_created' && p.data.action === action,
      ),
    ).toBeUndefined();
    expect(captures.routed).toHaveLength(0);
  });
});
