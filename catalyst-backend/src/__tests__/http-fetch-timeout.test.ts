import { describe, it, expect, afterEach } from "vitest";
import http from "http";
import { fetchWithTimeout } from "../lib/http-fetch.js";

const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("F21 fetchWithTimeout", () => {
  it("aborts a stalled upstream instead of hanging forever", async () => {
    const server = http.createServer((_req, _res) => {
      // Never respond.
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    const started = Date.now();
    await expect(
      fetchWithTimeout(`http://127.0.0.1:${port}/stall`, { timeoutMs: 60 }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("respects a caller-provided abort signal", async () => {
    const server = http.createServer((_req, _res) => {});
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    const controller = new AbortController();
    const promise = fetchWithTimeout(`http://127.0.0.1:${port}/stall`, {
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(promise).rejects.toThrow();
  });

  it("returns the response for a healthy upstream", async () => {
    const server = http.createServer((_req, res) => {
      res.end("ok");
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    const res = await fetchWithTimeout(`http://127.0.0.1:${port}/ok`, { timeoutMs: 1000 });
    expect(await res.text()).toBe("ok");
  });
});
