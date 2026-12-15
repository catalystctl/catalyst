import { describe, it, expect } from "vitest";
import { Readable } from "stream";
import { sendRemoteBody } from "../lib/remote-stream.js";

function collect(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (c) => chunks.push(Buffer.from(c)));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

describe("F22 remote body streaming", () => {
  it("pipes a fetch body stream to the reply without buffering", async () => {
    const payload = Buffer.from("agent-binary-bytes".repeat(1024));
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(payload.subarray(0, 100));
          controller.enqueue(payload.subarray(100));
          controller.close();
        },
      }),
      { headers: { "content-length": String(payload.length) } },
    );
    const headers: Record<string, string> = {};
    let sent: unknown;
    const reply = {
      header(name: string, value: string) {
        headers[name] = value;
      },
      send(payloadOut: unknown) {
        sent = payloadOut;
        return payloadOut;
      },
    };
    sendRemoteBody(response, reply);
    expect(sent).toBeInstanceOf(Readable);
    expect(headers["Content-Length"]).toBe(String(payload.length));
    const bytes = await collect(sent as Readable);
    expect(bytes.equals(payload)).toBe(true);
  });
});
