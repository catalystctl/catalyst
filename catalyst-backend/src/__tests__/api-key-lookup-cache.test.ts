import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { prisma } from "../db.js";
import { verifyAgentApiKey, invalidateAgentApiKeyCache } from "../lib/agent-auth.js";
import {
  createApiKey,
  verifyApiKey,
  invalidateVerifiedApiKeyCache,
} from "../services/api-key-service.js";
import { nanoid } from "nanoid";

describe("F12/F14 API key deterministic lookup and cache-first verification", () => {
  const nodeId = `test-node-${nanoid(8)}`;
  const userIds: string[] = [];
  const keyIds: string[] = [];
  const locationId = `test-loc-${nanoid(8)}`;
  let agentKeyRaw = "";
  let panelKeyRaw = "";

  beforeAll(async () => {
    if (!process.env.API_KEY_SECRET?.trim()) {
      process.env.API_KEY_SECRET = "vitest-api-key-secret-do-not-use-in-production";
    }
    const user = await prisma.user.create({
      data: {
        id: `test-user-${nanoid(8)}`,
        email: `lookup-${nanoid(8)}@example.com`,
        name: "Lookup User",
        username: `lookup${nanoid(8)}`,
        emailVerified: true,
      },
    });
    userIds.push(user.id);

    await prisma.location.create({
      data: { id: locationId, name: `Loc ${nanoid(4)}`, description: "test" },
    });
    await prisma.node.create({
      data: {
        id: nodeId,
        name: `node-${nanoid(4)}`,
        hostname: "host",
        publicAddress: "127.0.0.1",
        secret: nanoid(32),
        maxMemoryMb: 1024,
        maxCpuCores: 1,
        locationId,
      },
    });

    const agentKey = await createApiKey({
      userId: user.id,
      name: "agent-key",
      prefix: "catalyst",
      metadata: { nodeId, purpose: "agent" },
      rateLimitEnabled: false,
    });
    agentKeyRaw = agentKey.key;
    keyIds.push(agentKey.id);

    const panelKey = await createApiKey({
      userId: user.id,
      name: "panel-key",
      prefix: "catalyst",
      permissions: ["server.read"],
      rateLimitEnabled: false,
    });
    panelKeyRaw = panelKey.key;
    keyIds.push(panelKey.id);
    invalidateVerifiedApiKeyCache();
    invalidateAgentApiKeyCache();
  });

  afterAll(async () => {
    invalidateVerifiedApiKeyCache();
    invalidateAgentApiKeyCache();
    if (keyIds.length) {
      await prisma.apikey.deleteMany({ where: { id: { in: keyIds } } });
    }
    await prisma.node.delete({ where: { id: nodeId } }).catch(() => {});
    await prisma.location.delete({ where: { id: locationId } }).catch(() => {});
    if (userIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  beforeEach(() => {
    invalidateAgentApiKeyCache();
    invalidateVerifiedApiKeyCache();
  });

  it("verifies agent keys via one indexed keyLookup lookup, no prefix scan", async () => {
    const findMany = vi.spyOn(prisma.apikey, "findMany");
    const findUnique = vi.spyOn(prisma.apikey, "findUnique");
    expect(await verifyAgentApiKey(prisma, nodeId, agentKeyRaw)).toBe(true);
    expect(findMany).not.toHaveBeenCalled();
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { keyLookup: expect.any(String) } }),
    );
    findMany.mockRestore();
    findUnique.mockRestore();
  });

  it("consults the agent key cache before any database call", async () => {
    expect(await verifyAgentApiKey(prisma, nodeId, agentKeyRaw)).toBe(true);
    const findMany = vi.spyOn(prisma.apikey, "findMany");
    const findUnique = vi.spyOn(prisma.apikey, "findUnique");
    const update = vi.spyOn(prisma.apikey, "update");
    expect(await verifyAgentApiKey(prisma, nodeId, agentKeyRaw)).toBe(true);
    expect(findMany).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    findMany.mockRestore();
    findUnique.mockRestore();
    update.mockRestore();
  });

  it("caches negative results? no — invalid keys still do a lookup but never scan all keys", async () => {
    const findMany = vi.spyOn(prisma.apikey, "findMany");
    expect(await verifyAgentApiKey(prisma, nodeId, "catalyst_wrongkey")).toBe(false);
    // A miss on the deterministic lookup may fall back to legacy NULL rows,
    // but the query is constrained to keyLookup: null, never all keys.
    for (const call of findMany.mock.calls) {
      expect((call[0] as { where?: { keyLookup?: unknown } })?.where?.keyLookup).toBeNull();
    }
    findMany.mockRestore();
  });

  it("panel key verification uses the indexed lookup instead of scanning every key", async () => {
    const findMany = vi.spyOn(prisma.apikey, "findMany");
    const findUnique = vi.spyOn(prisma.apikey, "findUnique");
    const result = await verifyApiKey(panelKeyRaw);
    expect(result?.valid).toBe(true);
    expect(findMany).not.toHaveBeenCalled();
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { keyLookup: expect.any(String) } }),
    );
    findMany.mockRestore();
    findUnique.mockRestore();
  });
});
