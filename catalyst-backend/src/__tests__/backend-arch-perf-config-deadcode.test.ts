import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync, existsSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { attachPrismaLogging } from "../lib/prisma-logging.js";
import { generateDeploymentScript } from "../lib/deploy-script.js";

const SRC = join(process.cwd(), "src");
const readSrc = (rel: string) => readFileSync(join(SRC, rel), "utf8");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("F27 dead code removal", () => {
  it("removes unused auth/rbac middleware, network-isolation and stale .eslintrc", () => {
    expect(existsSync(join(SRC, "middleware/auth.ts"))).toBe(false);
    expect(existsSync(join(SRC, "middleware/rbac.ts"))).toBe(false);
    expect(existsSync(join(SRC, "lib/network-isolation.ts"))).toBe(false);
    expect(existsSync(join(process.cwd(), ".eslintrc.json"))).toBe(false);
    const helpers = readSrc("routes/servers/_helpers.ts");
    expect(helpers).not.toContain("export { nanoid }");
    expect(helpers).not.toMatch(/export \{ v4 as uuidv4 \}/);
    expect(helpers).not.toContain("isAdminUser");
  });
});

describe("F26 shared installed-items helper", () => {
  it("both mod and plugin installed routes share one listing implementation", () => {
    const shared = readSrc("routes/servers/mod-plugins-shared.ts");
    const mod = readSrc("routes/servers/mod-plugins-mod.ts");
    const plugin = readSrc("routes/servers/mod-plugins-plugin.ts");
    expect(shared).toContain("const listInstalledItems = async");
    const calls =
      (mod.match(/listInstalledItems\(server, normalizedBase,/g) ?? []).length +
      (plugin.match(/listInstalledItems\(server, normalizedBase,/g) ?? []).length;
    expect(calls).toBe(2);
    expect((shared.match(/latestVersionName: meta\?\.latestVersionName/g) ?? []).length).toBe(1);
  });
});

describe("F29 process.env reads routed through config", () => {
  it("parses TRUST_PROXY, limits and fair mode through config", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "test-secret");
    vi.stubEnv("DATABASE_URL", "postgresql://x:y@localhost:5432/x");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("TRUST_PROXY", "true");
    vi.stubEnv("MAX_AGENT_CONNECTIONS", "42");
    vi.stubEnv("BENCHMARK_FAIR", "1");
    vi.resetModules();
    const cfg = await import("../config.js");
    expect(cfg.config.server.trustProxy).toBe(true);
    expect(cfg.config.limits.maxAgentConnections).toBe(42);
    expect(cfg.isFairMode()).toBe(true);

    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    const prodCfg = await import("../config.js");
    expect(prodCfg.isFairMode()).toBe(false);
    expect(prodCfg.isSuspensionEnforced()).toBe(true);

    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("TRUST_PROXY", "");
    vi.stubEnv("SUSPENSION_ENFORCED", "false");
    vi.resetModules();
    const offCfg = await import("../config.js");
    expect(offCfg.config.server.trustProxy).toBe(false);
    expect(offCfg.isSuspensionEnforced()).toBe(false);
  });

  it("hot paths no longer read the bypassed env vars directly", () => {
    const server = readSrc("server.ts");
    const gateway = [
      "websocket/gateway.ts",
      "websocket/gateway-shared.ts",
      "websocket/gateway-base.ts",
      "websocket/gateway-connection.ts",
      "websocket/gateway-agent.ts",
      "websocket/gateway-client.ts",
      "websocket/gateway-routing.ts",
      "websocket/gateway-api.ts",
      "websocket/gateway-message-handlers.ts",
    ].map((file) => readSrc(file)).join("\n");
    const helpers = readSrc("routes/servers/_helpers.ts");
    const apiKeys = readSrc("services/api-key-service.ts");
    const scheduler = readSrc("services/task-scheduler.ts");
    expect(server).not.toMatch(/process\.env\.(TRUST_PROXY|SUSPENSION_ENFORCED|DISABLE_RATE_LIMIT|BENCHMARK_FAIR)/);
    expect(server).not.toContain('process.env.PORT');
    expect(gateway).not.toMatch(/process\.env\.(SUSPENSION_ENFORCED|MAX_AGENT_CONNECTIONS|MAX_CLIENT_CONNECTIONS|MAX_CONNECTIONS_PER_USER)/);
    expect(helpers).not.toContain("process.env.SUSPENSION_ENFORCED");
    expect(apiKeys).not.toMatch(/process\.env\.(DISABLE_RATE_LIMIT|BENCHMARK_FAIR)/);
    expect(scheduler).not.toContain("process.env.TZ");
  });
});

describe("F30 patterns: prisma pino logging, lint rule, deploy-script extraction", () => {
  it("routes Prisma warn/error events through pino", () => {
    const handlers: Record<string, (event: any) => void> = {};
    const client = {
      $on: (event: "warn" | "error", cb: (event: any) => void) => {
        handlers[event] = cb;
      },
    };
    const logger = { warn: vi.fn(), error: vi.fn() };
    attachPrismaLogging(client, logger as any);
    handlers.warn({ message: "slow query", target: "queries" });
    handlers.error({ message: "db down" });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ prisma: expect.objectContaining({ message: "slow query" }) }),
      "slow query",
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ prisma: expect.objectContaining({ message: "db down" }) }),
      "db down",
    );
    const db = readSrc("db.ts");
    expect(db).toContain("PRISMA_LOG_OPTIONS");
    expect(db).not.toContain('log: ["info", "warn", "error"]');
  });

  it("enables no-floating-promises as an error and has no uuid/node-fetch imports left", () => {
    const eslint = readFileSync(join(process.cwd(), "eslint.config.mjs"), "utf8");
    expect(eslint).toContain("'@typescript-eslint/no-floating-promises': 'error'");
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
    expect(pkg.dependencies?.["uuid"]).toBeUndefined();
    expect(pkg.dependencies?.["node-fetch"]).toBeUndefined();
    for (const file of walk(SRC)) {
      if (file.includes("__tests__")) continue;
      const src = readFileSync(file, "utf8");
      expect(src, file).not.toMatch(/from ['"]uuid['"]/);
      expect(src, file).not.toMatch(/from ['"]node-fetch['"]/);
    }
  });

  it("deployment script generator lives outside server.ts and builds a key-file bootstrap", () => {
    const server = readSrc("routes/server-inline.ts");
    expect(server).toMatch(/from ['"]\.\.?\/lib\/deploy-script\.js['"]/);
    expect(server).not.toContain("DEPLOYMENT SCRIPT GENERATOR");
    const script = generateDeploymentScript(
      "https://panel.example.com",
      "node-1",
      "node.example.com",
      "catalyst_secret",
      {},
    );
    expect(script).toContain("CATALYST_API_KEY_FILE");
    expect(script).toContain("chmod 600");
    expect(script).toContain("NODE_ID='node-1'");
  });
});
