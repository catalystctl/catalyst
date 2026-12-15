import { afterEach, describe, expect, it, vi } from "vitest";
import { CatalystClient, CatalystApiError, unwrap } from "../client.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const config = {
  panelBase: "https://panel.example.com",
  apiBase: "https://panel.example.com/api",
  apiKey: "catalyst_test",
};

describe("CatalystClient", () => {
  it("sends the API key as a bearer token and unwraps the data envelope", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ success: true, data: { id: "srv_1" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new CatalystClient(config);
    const result = await client.get("/servers/srv_1");

    expect(result).toEqual({ id: "srv_1" });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://panel.example.com/api/servers/srv_1");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer catalyst_test",
    );
  });

  it("raises CatalystApiError with the panel error code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "Not found", code: "NOT_FOUND" }, 404)),
    );
    const client = new CatalystClient(config);
    const error = await client.get("/servers/missing").catch((e) => e);
    expect(error).toBeInstanceOf(CatalystApiError);
    expect((error as CatalystApiError).status).toBe(404);
    expect((error as CatalystApiError).code).toBe("NOT_FOUND");
  });

  it("preserves structured validation details on errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          { error: "Invalid request body", code: "VALIDATION_ERROR", details: [{ field: "name" }] },
          400,
        ),
      ),
    );
    const error = await new CatalystClient(config).post("/servers", {}).catch((e) => e);
    expect(error).toBeInstanceOf(CatalystApiError);
    expect((error as CatalystApiError).details).toEqual([{ field: "name" }]);
    expect((error as CatalystApiError).message).toContain("Invalid request body");
  });

  it("maps timeouts and network failures to distinct stable codes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            });
          }),
      ),
    );
    const timedOut = await new CatalystClient(config)
      .request({ method: "GET", path: "/slow", timeoutMs: 5 })
      .catch((e) => e);
    expect(timedOut).toBeInstanceOf(CatalystApiError);
    expect((timedOut as CatalystApiError).code).toBe("TIMEOUT");
    expect((timedOut as CatalystApiError).status).toBe(0);

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("getaddrinfo ENOTFOUND"); }));
    const network = await new CatalystClient(config).get("/x").catch((e) => e);
    expect((network as CatalystApiError).code).toBe("NETWORK_ERROR");
  });

  it("unwraps only explicit success envelopes", () => {
    expect(unwrap({ success: true, data: { a: 1 }, extra: true })).toEqual({ a: 1 });
    expect(unwrap({ data: { a: 1 } })).toEqual({ data: { a: 1 } });
    expect(unwrap({ data: { a: 1 }, other: 2 })).toEqual({ data: { a: 1 }, other: 2 });
    expect(unwrap({ success: false, data: { a: 1 } })).toEqual({ success: false, data: { a: 1 } });
  });

  it("rejects path traversal and query injection before fetching", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    const client = new CatalystClient(config);
    for (const badPath of ["/servers/../admin", "/servers/a?x=1", "/servers/a#frag"]) {
      const error = await client.get(badPath).catch((e) => e);
      expect(error, badPath).toBeInstanceOf(CatalystApiError);
      expect((error as CatalystApiError).code).toBe("INVALID_PATH");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns structured metadata for non-JSON text and binary responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("x".repeat(9000), {
            status: 200,
            headers: { "Content-Type": "text/plain" },
          }),
      ),
    );
    const longText = await new CatalystClient(config).get("/files/download");
    expect(longText).toMatchObject({ mimeType: "text/plain", truncated: true, totalChars: 9000 });

    const binaryBytes = new Uint8Array([0, 1, 2, 255]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(binaryBytes, {
            status: 200,
            headers: { "Content-Type": "application/octet-stream" },
          }),
      ),
    );
    const binary = (await new CatalystClient(config).get("/files/download")) as {
      base64: string;
      mimeType: string;
      byteLength: number;
      truncated: boolean;
    };
    expect(binary).toMatchObject({ mimeType: "application/octet-stream", byteLength: 4, truncated: false });
    expect(Buffer.from(binary.base64, "base64")).toEqual(Buffer.from(binaryBytes));
  });

  it("health() uses the panel base, reports status and enforces a timeout", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ status: "ok" }, 200));
    vi.stubGlobal("fetch", fetchMock);
    expect(await new CatalystClient(config).health()).toEqual({
      ok: true,
      status: 200,
      body: { status: "ok" },
    });
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe("https://panel.example.com/health");

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "down" }, 503)));
    expect(await new CatalystClient(config).health()).toEqual({
      ok: false,
      status: 503,
      body: { error: "down" },
    });

    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          }),
      ),
    );
    const pending = new CatalystClient(config).health().catch((e) => e);
    await vi.advanceTimersByTimeAsync(30_001);
    const timedOut = await pending;
    vi.useRealTimers();
    expect(timedOut).toBeInstanceOf(CatalystApiError);
    expect((timedOut as CatalystApiError).code).toBe('TIMEOUT');
  });
});
