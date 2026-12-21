/**
 * GHSA-6v63-f57h-h6j6 — first-run setup token.
 *
 * On an empty database the setup wizard is reachable by anyone who can reach
 * the panel. The first administrator may only be created when the caller
 * presents the out-of-band SETUP_TOKEN. The partial-setup recovery branch
 * (users exist, no admin) requires the same token — an existing account's
 * password alone is not operator proof (audit 01-backend-security #6).
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = { ...process.env };

type HarnessOptions = {
  serverToken?: string;
  userCount?: number;
  adminCount?: number;
  existingUser?: any;
};

async function loadSetup(options: HarnessOptions = {}) {
  vi.resetModules();
  // The route module transitively imports config.ts, which validates the
  // environment at import time. Keep the test independent of a local .env.
  process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
  process.env.BETTER_AUTH_SECRET ??= "test-better-auth-secret";
  if (options.serverToken === undefined) {
    delete process.env.SETUP_TOKEN;
  } else {
    process.env.SETUP_TOKEN = options.serverToken;
  }

  const userCount = options.userCount ?? 0;
  const adminCount = options.adminCount ?? 0;
  const signUpEmail = vi.fn(async () => ({
    headers: new Headers(),
    response: { user: { id: "new-admin" } },
  }));
  const signInEmail = vi.fn(async () => ({
    user: { id: options.existingUser?.id ?? "existing" },
  }));
  const applySetupEnvVars = vi.fn(async () => {});

  const fullUser = {
    id: "new-admin",
    email: "admin@example.com",
    username: "admin",
    name: "admin",
    firstName: null,
    lastName: null,
    image: null,
    role: "administrator",
    emailVerified: true,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    roles: [
      {
        id: "role-admin",
        name: "Administrator",
        permissions: ["*"],
      },
    ],
  };

  const prisma = {
    user: {
      count: vi.fn(async (args?: any) =>
        args?.where ? adminCount : userCount,
      ),
      findUnique: vi.fn(async () => options.existingUser ?? fullUser),
      update: vi.fn(async () => fullUser),
      create: vi.fn(async () => fullUser),
    },
    role: {
      upsert: vi.fn(async () => ({ id: "role-admin", permissions: ["*"] })),
      count: vi.fn(async () => 0),
    },
    themeSettings: {
      upsert: vi.fn(async () => ({})),
    },
    systemSetting: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      upsert: vi.fn(async () => ({ id: "setup" })),
      count: vi.fn(async () => 0),
    },
    server: {
      count: vi.fn(async () => 0),
    },
    $queryRaw: vi.fn(async () => []),
  };

  vi.doMock("../db.js", () => ({ prisma }));
  vi.doMock("../auth.js", () => ({ auth: { api: { signUpEmail, signInEmail } } }));
  vi.doMock("../services/env-settings.js", () => ({
    applySetupEnvVars,
    getEnvRestartStatus: async () => ({ restartRequired: false }),
    getSetupEnvVars: () => [],
  }));
  vi.doMock("../services/error-logger.js", () => ({
    captureSystemError: async () => {},
  }));
  vi.doMock("../lib/config-cache.js", () => ({
    invalidateConfig: async () => {},
  }));

  const mod = await import("../routes/setup.js");
  const handlers: Record<string, any> = {};
  const app = {
    get(path: string, ...args: any[]) {
      handlers[`GET ${path}`] = args[args.length - 1];
    },
    post(path: string, ...args: any[]) {
      handlers[`POST ${path}`] = args[args.length - 1];
    },
    log: { warn: () => {}, error: () => {} },
  } as any;
  await mod.setupRoutes(app);

  const makeReply = () => {
    const reply: any = {
      statusCode: 200,
      headers: {} as Record<string, string>,
      status(code: number) {
        reply.statusCode = code;
        return reply;
      },
      send(body: any) {
        reply.body = body;
        return reply;
      },
      header(name: string, value: string) {
        reply.headers[name] = value;
        return reply;
      },
    };
    return reply;
  };

  const validBody = {
    email: "admin@example.com",
    username: "admin",
    password: "StrongPassword!123",
    panelName: "Catalyst",
  };

  return {
    handlers,
    signUpEmail,
    signInEmail,
    applySetupEnvVars,
    makeReply,
    validBody,
    async complete(body: any) {
      const reply = makeReply();
      const request = {
        body,
        headers: {},
        log: { warn: () => {}, error: () => {} },
      };
      await handlers["POST /complete"](request, reply);
      return reply;
    },
    async status() {
      const reply = makeReply();
      const request = {
        headers: {},
        log: { warn: () => {}, error: () => {} },
      };
      await handlers["GET /status"](request, reply);
      return reply;
    },
  };
}

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.doUnmock("../db");
  vi.doUnmock("../auth");
  vi.doUnmock("../services/env-settings");
  vi.doUnmock("../services/error-logger");
  vi.doUnmock("../lib/config-cache");
  vi.resetModules();
});

describe("POST /api/setup/complete — empty-database setup token", () => {
  it("fails closed when SETUP_TOKEN is not configured on the server", async () => {
    const h = await loadSetup(); // no SETUP_TOKEN
    const reply = await h.complete({ ...h.validBody, setupToken: "anything" });

    expect(reply.statusCode).toBe(503);
    expect(reply.body.code).toBe("SETUP_TOKEN_NOT_CONFIGURED");
    expect(h.signUpEmail).not.toHaveBeenCalled();
    expect(h.applySetupEnvVars).not.toHaveBeenCalled();
  });

  it("treats the public .env.example placeholder as not configured", async () => {
    const h = await loadSetup({
      serverToken: "CHANGE_ME_GENERATE_A_SETUP_TOKEN",
    });
    const reply = await h.complete({
      ...h.validBody,
      setupToken: "CHANGE_ME_GENERATE_A_SETUP_TOKEN",
    });

    expect(reply.statusCode).toBe(503);
    expect(reply.body.code).toBe("SETUP_TOKEN_NOT_CONFIGURED");
    expect(h.signUpEmail).not.toHaveBeenCalled();
  });

  it("rejects a missing client setup token", async () => {
    const h = await loadSetup({ serverToken: "test-setup-token" });
    const reply = await h.complete(h.validBody);

    expect(reply.statusCode).toBe(400);
    expect(reply.body.code).toBe("SETUP_TOKEN_REQUIRED");
    expect(h.signUpEmail).not.toHaveBeenCalled();
    expect(h.applySetupEnvVars).not.toHaveBeenCalled();
  });

  it("rejects a wrong setup token", async () => {
    const h = await loadSetup({ serverToken: "test-setup-token" });
    const reply = await h.complete({
      ...h.validBody,
      setupToken: "wrong-token",
    });

    expect(reply.statusCode).toBe(403);
    expect(reply.body.code).toBe("SETUP_TOKEN_INVALID");
    expect(h.signUpEmail).not.toHaveBeenCalled();
    expect(h.applySetupEnvVars).not.toHaveBeenCalled();
  });

  it("creates the first administrator with the correct setup token", async () => {
    const h = await loadSetup({ serverToken: "test-setup-token" });
    const reply = await h.complete({
      ...h.validBody,
      setupToken: "test-setup-token",
    });

    expect(reply.statusCode).toBe(200);
    expect(reply.body.success).toBe(true);
    expect(reply.body.data.username).toBe("admin");
    expect(h.signUpEmail).toHaveBeenCalledTimes(1);
    // The token must never be echoed back in the API response.
    expect(JSON.stringify(reply.body)).not.toContain("test-setup-token");
  });
});

describe("POST /api/setup/complete — recovery path", () => {
  const existingUser = {
    id: "existing",
    email: "admin@example.com",
    username: "admin",
    name: "admin",
    firstName: null,
    lastName: null,
    image: null,
    role: "user",
    emailVerified: true,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    roles: [
      { id: "role-user", name: "User", permissions: ["server.read"] },
    ],
  };

  it("requires the setup token when users exist but no admin", async () => {
    const h = await loadSetup({
      userCount: 1,
      adminCount: 0,
      existingUser,
    });
    const reply = await h.complete(h.validBody);

    expect(reply.statusCode).toBe(503);
    expect(reply.body.code).toBe("SETUP_TOKEN_NOT_CONFIGURED");
    expect(h.signInEmail).not.toHaveBeenCalled();
  });

  it("completes recovery when the setup token is valid", async () => {
    const h = await loadSetup({
      serverToken: "test-setup-token",
      userCount: 1,
      adminCount: 0,
      existingUser,
    });
    const reply = await h.complete({
      ...h.validBody,
      setupToken: "test-setup-token",
    });

    expect(reply.statusCode).toBe(200);
    expect(reply.body.success).toBe(true);
    expect(h.signInEmail).toHaveBeenCalledTimes(1);
    expect(h.signUpEmail).not.toHaveBeenCalled();
  });
});

describe("GET /api/setup/status — setup token requirement", () => {
  it("marks the token required only for the empty-database branch", async () => {
    const empty = await loadSetup({ userCount: 0 });
    const emptyReply = await empty.status();
    expect(emptyReply.body).toEqual({
      setupRequired: true,
      setupTokenRequired: true,
    });

    const installed = await loadSetup({ userCount: 1 });
    const installedReply = await installed.status();
    expect(installedReply.body).toEqual({ setupRequired: false });
    expect(installedReply.body).not.toHaveProperty("setupTokenRequired");
  });
});
