import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { prisma } from "../db.js";
import {
  createApiKey,
  invalidateVerifiedApiKeyCache,
  flushApiKeyUsage,
} from "../services/api-key-service.js";
import { createAuthenticate } from "../middleware/authenticate.js";
import { resolveUserPermissions } from "../lib/permissions-catalog.js";
import { clearRateLimiterMemory } from "../lib/rate-limiter.js";
import { nanoid } from "nanoid";

function fakeReply() {
  const reply: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      reply.statusCode = code;
      return reply;
    },
    send(payload: unknown) {
      reply.body = payload;
      return reply;
    },
  };
  return reply;
}

describe("F13 API-key REST auth avoids per-request Postgres writes and user lookups", () => {
  const userIds: string[] = [];
  const keyIds: string[] = [];
  let userId = "";
  let keyRaw = "";
  let roleId = "";

  beforeAll(async () => {
    if (!process.env.API_KEY_SECRET?.trim()) {
      process.env.API_KEY_SECRET = "vitest-api-key-secret-do-not-use-in-production";
    }
    const user = await prisma.user.create({
      data: {
        id: `test-user-${nanoid(8)}`,
        email: `apik-${nanoid(8)}@example.com`,
        name: "API Key User",
        username: `apik${nanoid(8)}`,
        emailVerified: true,
      },
    });
    userId = user.id;
    userIds.push(user.id);
    const role = await prisma.role.create({
      data: {
        name: `apik-role-${nanoid(8)}`,
        permissions: ["server.read"],
        users: { connect: { id: userId } },
      },
    });
    roleId = role.id;
    const key = await createApiKey({
      userId,
      name: "polling-key",
      prefix: "catalyst",
      allPermissions: true,
      rateLimitEnabled: true,
      rateLimitMax: 1000,
      rateLimitTimeWindow: 60_000,
    });
    keyRaw = key.key;
    keyIds.push(key.id);
  });

  afterAll(async () => {
    await flushApiKeyUsage().catch(() => {});
    invalidateVerifiedApiKeyCache();
    if (keyIds.length) {
      await prisma.apikey.deleteMany({ where: { id: { in: keyIds } } });
    }
    if (roleId) {
      await prisma.role.delete({ where: { id: roleId } }).catch(() => {});
    }
    if (userIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  beforeEach(() => {
    clearRateLimiterMemory();
  });

  it("authenticates warm API-key requests without user lookups or apikey row writes", async () => {
    const authenticate = createAuthenticate({
      logger: { warn: () => {}, error: () => {} },
    });
    // Warm both the key cache and the permission cache.
    await resolveUserPermissions(userId);
    const warmReq: any = {
      headers: { authorization: `Bearer ${keyRaw}` },
      routeOptions: { config: {} },
    };
    const warmReply = fakeReply();
    await authenticate(warmReq, warmReply);
    expect(warmReply.statusCode).toBe(200);
    expect(warmReq.user.userId).toBe(userId);

    const userFind = vi.spyOn(prisma.user, "findUnique");
    const keyUpdate = vi.spyOn(prisma.apikey, "update");
    const keyUpdateMany = vi.spyOn(prisma.apikey, "updateMany");

    for (let i = 0; i < 5; i++) {
      const req: any = {
        headers: { authorization: `Bearer ${keyRaw}` },
        routeOptions: { config: {} },
      };
      const reply = fakeReply();
      await authenticate(req, reply);
      expect(reply.statusCode).toBe(200);
      expect(req.user.userId).toBe(userId);
    }

    expect(userFind).not.toHaveBeenCalled();
    expect(keyUpdate).not.toHaveBeenCalled();
    expect(keyUpdateMany).not.toHaveBeenCalled();

    userFind.mockRestore();
    keyUpdate.mockRestore();
    keyUpdateMany.mockRestore();
  });

  it("batches usage counters into one flush instead of one write per request", async () => {
    await flushApiKeyUsage();
    const updateSpy = vi.spyOn(prisma.apikey, "update");
    await resolveUserPermissions(userId);
    const authenticate = createAuthenticate({
      logger: { warn: () => {}, error: () => {} },
    });
    for (let i = 0; i < 4; i++) {
      const req: any = {
        headers: { authorization: `Bearer ${keyRaw}` },
        routeOptions: { config: {} },
      };
      await authenticate(req, fakeReply());
    }
    expect(updateSpy).not.toHaveBeenCalled();
    await flushApiKeyUsage();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    const call = updateSpy.mock.calls[0][0] as any;
    expect(call.data.requestCount.increment).toBeGreaterThanOrEqual(4);
    updateSpy.mockRestore();
  });

  it("enforces the key rate limit budget through the shared limiter (no DB counters)", async () => {
    const limitedKey = await createApiKey({
      userId,
      name: "limited-key",
      prefix: "catalyst",
      allPermissions: true,
      rateLimitEnabled: true,
      rateLimitMax: 2,
      rateLimitTimeWindow: 60_000,
    });
    keyIds.push(limitedKey.id);
    clearRateLimiterMemory();
    await resolveUserPermissions(userId);
    const authenticate = createAuthenticate({
      logger: { warn: () => {}, error: () => {} },
    });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const req: any = {
        headers: { authorization: `Bearer ${limitedKey.key}` },
        routeOptions: { config: {} },
      };
      const reply = fakeReply();
      await authenticate(req, reply);
      statuses.push(reply.statusCode);
    }
    expect(statuses).toEqual([200, 200, 401]);
  });
});
