import { describe, it, expect, vi, beforeEach } from "vitest";
import { publishFanout } from "../lib/event-bus.js";

describe("F6 event-bus fanout Redis cost", () => {
  const evalSha = vi.fn();
  const publish = vi.fn();
  const fakeRedis = { evalSha, publish } as any;

  beforeEach(() => {
    evalSha.mockReset();
    publish.mockReset();
    evalSha.mockResolvedValue(1);
    publish.mockResolvedValue(1);
  });

  it("claims the metrics dedupe key and publishes in a single Lua round trip", async () => {
    const wire = '{"type":"resource_stats","cpu":42}';
    publishFanout(
      {
        scope: "server",
        serverId: "srv-1",
        eventType: "resource_stats",
        payload: { type: "resource_stats", cpu: 42 },
        wire,
      },
      fakeRedis,
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(evalSha).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
    const [script, keys, args] = evalSha.mock.calls[0];
    expect(script).toContain("NX");
    expect(script).toContain("PX");
    expect(script).toContain("PUBLISH");
    expect(keys[0]).toContain("metrics-fanout_srv-1_");
    expect(keys[1]).toBeTruthy();
    expect(args[0]).toBe(2_000);
    // The envelope embeds the pre-serialized wire verbatim.
    expect(args[1]).toContain(`"payload":${wire}`);
  });

  it("uses one publish for non-stats events and accepts a pre-serialized wire", async () => {
    const wire = '{"type":"console_output","data":"hi"}';
    publishFanout(
      {
        scope: "server",
        serverId: "srv-1",
        eventType: "console_output",
        payload: { type: "console_output", data: "hi" },
        wire,
      },
      fakeRedis,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(evalSha).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(1);
    const [channel, envelope] = publish.mock.calls[0];
    expect(channel).toBeTruthy();
    expect(envelope).toContain(`"payload":${wire}`);
  });
});
