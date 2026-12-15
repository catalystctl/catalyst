import { describe, it, expect } from "vitest";
import { RespParser } from "../lib/redis.js";

function encodeBulk(s: string): Buffer {
	return Buffer.from(`$${Buffer.byteLength(s)}\r\n${s}\r\n`, "utf8");
}

describe("F4 RESP parser buffer handling", () => {
	it("parses frames split across many single-byte chunks", () => {
		const parser = new RespParser();
		const payload = Buffer.concat([
			Buffer.from("*2\r\n"),
			encodeBulk("message"),
			encodeBulk("console-".repeat(500)),
			Buffer.from("+OK\r\n"),
		]);
		const out: unknown[] = [];
		for (let i = 0; i < payload.length; i++) {
			out.push(...parser.feed(payload.subarray(i, i + 1)));
		}
		expect(out).toHaveLength(2);
		expect((out[0] as unknown[])[0]).toBe("message");
		expect((out[0] as unknown[])[1]).toBe("console-".repeat(500));
		expect(out[1]).toBe("OK");
	});

	it("does not reallocate on every chunk (amortised buffer growth)", () => {
		const parser = new RespParser();
		const line = Buffer.from("+OK\r\n");
		// 5000 chunks: the old Buffer.concat-per-feed implementation allocated
		// once per chunk; the growable cursor allocates logarithmically.
		for (let i = 0; i < 5000; i++) {
			const parsed = parser.feed(line);
			expect(parsed).toEqual(["OK"]);
		}
		expect(parser.reallocationCount).toBeLessThan(50);
	});

	it("handles a large frame arriving in many chunks with bounded reallocation", () => {
		const parser = new RespParser();
		const big = "x".repeat(200_000);
		const frame = encodeBulk(big);
		const chunkSize = 4096;
		const parsed: unknown[] = [];
		for (let i = 0; i < frame.length; i += chunkSize) {
			parsed.push(...parser.feed(frame.subarray(i, i + chunkSize)));
		}
		expect(parsed).toEqual([big]);
		expect(parser.reallocationCount).toBeLessThan(40);
	});
});
