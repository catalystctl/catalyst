/**
 * Regression (audit 01-backend-security #3): the global/per-route rate-limit
 * key included the ephemeral TCP source port, so opening a new connection
 * reset every limiter. The key must be stable per identity and per client IP,
 * independent of the connection's port.
 */
import { describe, it, expect } from "vitest";
import { buildRateLimitKey, normalizeRateLimitIp } from "../lib/rate-limit-key.js";

describe("rate-limit key", () => {
  it("ignores the ephemeral TCP source port", () => {
    const a = buildRateLimitKey({
      ip: "203.0.113.10",
      headers: {},
      // socket ports are no longer read, but a caller may still pass a socket
      ...({ socket: { remoteAddress: "203.0.113.10", remotePort: 41000 } } as any),
    });
    const b = buildRateLimitKey({
      ip: "203.0.113.10",
      headers: {},
      ...({ socket: { remoteAddress: "203.0.113.10", remotePort: 52000 } } as any),
    });
    expect(a).toBe(b);
    expect(a).toBe("ip:203.0.113.10");
  });

  it("keys unauthenticated requests by normalized client IP", () => {
    const v1 = buildRateLimitKey({ ip: "198.51.100.4", headers: {} });
    const v2 = buildRateLimitKey({ ip: "198.51.100.4", headers: {} });
    expect(v1).toBe(v2);
    expect(v1).toBe("ip:198.51.100.4");
  });

  it("collapses IPv6 clients to their /64 prefix", () => {
    expect(normalizeRateLimitIp("2001:db8:abcd:12:1:2:3:4")).toBe("2001:db8:abcd:12");
    expect(normalizeRateLimitIp("2001:db8:abcd:12:ffff::9")).toBe("2001:db8:abcd:12");
    expect(normalizeRateLimitIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(
      buildRateLimitKey({ ip: "2001:db8:abcd:12:1::1", headers: {} }),
    ).toBe(buildRateLimitKey({ ip: "2001:db8:abcd:12:2::9", headers: {} }));
  });

  it("keys API keys by key hash, not socket", () => {
    const k1 = buildRateLimitKey({
      ip: "203.0.113.10",
      headers: { authorization: "Bearer catalyst_abcdef123456" },
      ...({ socket: { remotePort: 1000 } } as any),
    });
    const k2 = buildRateLimitKey({
      ip: "203.0.113.99",
      headers: { authorization: "Bearer catalyst_abcdef123456" },
      ...({ socket: { remotePort: 2000 } } as any),
    });
    expect(k1).toBe(k2);
    expect(k1.startsWith("key:")).toBe(true);
  });

  it("keys authenticated callers by user id", () => {
    expect(
      buildRateLimitKey({ ip: "203.0.113.10", headers: {}, user: { userId: "u1" } }),
    ).toBe("user:u1");
  });
});
