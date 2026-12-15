import { describe, it, expect, vi, afterEach, afterAll } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { nanoid } from "nanoid";
import { prisma } from "../db.js";
import { auth, initAuth } from "../auth.js";
import { requireSessionUser } from "../middleware/authenticate.js";
import { invalidateAuthSessionCache, SESSION_COOKIE_NAME } from "../lib/auth-session-cache.js";
import { formatSse } from "../utils/sse.js";
import {
  registerSseHeartbeat,
  getSseHeartbeatState,
} from "../lib/sse-heartbeat.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("F23 cached session auth for SSE routes", () => {
  const userIds: string[] = [];
  afterAll(async () => {
    invalidateAuthSessionCache();
    if (userIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  it("requireSessionUser serves repeat requests from the session cache", async () => {
    const user = await prisma.user.create({
      data: {
        email: `sse-auth-${nanoid(8)}@example.com`,
        username: `sseauth${nanoid(6)}`,
        name: "SSE Auth",
        emailVerified: true,
      },
    });
    userIds.push(user.id);
    invalidateAuthSessionCache();
    initAuth();

    const getSession = vi.spyOn(auth.api, "getSession").mockResolvedValue({
      user: { id: user.id, email: user.email, username: user.username },
    } as any);
    const token = `tok-${nanoid(16)}`;
    const request = {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}` },
    };
    const first = await requireSessionUser(request);
    expect(first?.userId).toBe(user.id);
    const second = await requireSessionUser(request);
    expect(second?.userId).toBe(user.id);
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it("SSE routes authenticate through the cached helper, not raw auth.api.getSession", () => {
    for (const file of ["routes/sse-events.ts", "routes/admin-events.ts"]) {
      const src = readFileSync(join(process.cwd(), "src", file), "utf8");
      expect(src).toContain("requireSessionUser");
      expect(src).not.toContain("auth.api.getSession");
    }
  });
});

describe("F23/F24 single SSE heartbeat timer and cached frames", () => {
  it("uses one process-wide timer for all SSE subscribers", () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const unregisters = [0, 1, 2].map((i) =>
      registerSseHeartbeat({
        comment: (t) => calls.push(`comment-${i}-${t}`),
        push: (event) => calls.push(`push-${i}-${event}`),
        touch: () => calls.push(`touch-${i}`),
      }),
    );
    expect(getSseHeartbeatState()).toEqual({ subscribers: 3, active: true });
    vi.advanceTimersByTime(25_000);
    expect(calls.filter((c) => c.startsWith("comment-")).length).toBe(3);
    expect(calls.filter((c) => c.startsWith("push-")).length).toBe(3);
    expect(calls.filter((c) => c.startsWith("touch-")).length).toBe(3);
    for (const u of unregisters) u();
    expect(getSseHeartbeatState()).toEqual({ subscribers: 0, active: false });
  });

  it("formats JSON SSE payloads once per event without newline copies", () => {
    const replaceSpy = vi.spyOn(String.prototype, "replace");
    const wire = '{"type":"resource_stats","cpuPercent":42}';
    const a = formatSse("resource_stats", wire);
    const b = formatSse("resource_stats", wire);
    expect(a).toBe('event: resource_stats\ndata: {"type":"resource_stats","cpuPercent":42}\n\n');
    expect(b).toBe(a);
    expect(replaceSpy).not.toHaveBeenCalled();
    // Plain-text payloads still escape newlines.
    const multiline = formatSse("message", "line1\nline2");
    expect(multiline).toContain("data: line1\\nline2");
  });
});
