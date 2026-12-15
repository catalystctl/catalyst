import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/** Canonical API version prefix; unversioned `/api/...` stays as an alias. */
export const API_VERSION_PREFIX = "/api/v1";
export const API_ALIAS_SUNSET = "Sat, 31 Dec 2027 00:00:00 GMT";

/**
 * Route `/api/v1/<rest>` to the existing unversioned route `/api/<rest>`.
 * The query string is preserved; non-API and already-rewritten URLs pass
 * through unchanged.
 */
export function rewriteVersionedApiUrl(rawUrl: string): string {
	if (rawUrl === API_VERSION_PREFIX || rawUrl.startsWith(`${API_VERSION_PREFIX}?`)) {
		return `/api${rawUrl.slice(API_VERSION_PREFIX.length)}`;
	}
	if (rawUrl.startsWith(`${API_VERSION_PREFIX}/`)) {
		return `/api${rawUrl.slice(API_VERSION_PREFIX.length)}`;
	}
	return rawUrl;
}

/** The unversioned successor path for a legacy `/api/...` URL. */
export function successorVersionPath(rawUrl: string): string | undefined {
	if (!rawUrl.startsWith("/api/") || rawUrl.startsWith(`${API_VERSION_PREFIX}/`)) return undefined;
	const pathname = rawUrl.split("?")[0];
	return `${API_VERSION_PREFIX}${pathname.slice("/api".length)}`;
}

/**
 * Mark legacy unversioned API responses as deprecated aliases and point at
 * the canonical `/api/v1/...` path (Deprecation + Sunset + Link headers).
 */
export function registerApiVersioning(app: FastifyInstance): void {
	app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
		const rawUrl = (request.raw as { originalUrl?: string }).originalUrl ?? request.raw.url ?? "";
		const successor = successorVersionPath(rawUrl);
		if (!successor) return;
		reply.header("Deprecation", "true");
		reply.header("Sunset", API_ALIAS_SUNSET);
		reply.header("Link", `<${successor}>; rel="successor-version"`);
	});
}
