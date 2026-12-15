import { Readable } from "stream";

/**
 * Pipe a remote fetch body straight to a Fastify reply instead of buffering
 * the whole file in the heap (an agent binary is several MB per concurrent
 * download). Falls back to a buffer only when the response has no stream.
 */
export function sendRemoteBody(
	response: Response,
	reply: {
		header(name: string, value: string): unknown;
		send(payload: unknown): unknown;
	},
): unknown {
	const contentLength = response.headers.get("content-length");
	if (contentLength) reply.header("Content-Length", contentLength);
	if (response.body) {
		const stream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
		return reply.send(stream);
	}
	return response.arrayBuffer().then((buffer) => {
		const bytes = Buffer.from(buffer);
		reply.header("Content-Length", String(bytes.length));
		return reply.send(bytes);
	});
}
