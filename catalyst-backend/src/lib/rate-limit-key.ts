import crypto from "crypto";

/**
 * Normalize a client IP for rate-limit bucketing.
 *
 * IPv4 addresses pass through unchanged; IPv4-mapped IPv6 (`::ffff:a.b.c.d`)
 * collapses to the IPv4 form; native IPv6 collapses to its /64 prefix so a
 * client rotating addresses inside its own subnet cannot reset its bucket.
 */
export function normalizeRateLimitIp(ip: string | undefined | null): string {
	if (!ip) return "unknown";
	let addr = ip.trim().toLowerCase();
	if (!addr) return "unknown";
	if (addr.startsWith("[") && addr.endsWith("]")) addr = addr.slice(1, -1);
	if (addr.startsWith("::ffff:")) {
		const v4 = addr.slice("::ffff:".length);
		if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return v4;
	}
	if (!addr.includes(":")) return addr;
	const zoneIndex = addr.indexOf("%");
	if (zoneIndex !== -1) addr = addr.slice(0, zoneIndex);
	const halves = addr.split("::");
	if (halves.length > 2) return addr;
	const left = halves[0] ? halves[0].split(":") : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const missing = Math.max(0, 8 - (left.length + right.length));
	const groups =
		halves.length === 2
			? [...left, ...Array.from({ length: missing }, () => "0"), ...right]
			: left;
	const normalized = groups
		.map((g) => (g || "0").replace(/^0+(?=.{1})/, ""))
		.slice(0, 8);
	// /64 prefix — the smallest subnet usually assigned to one client.
	return normalized.slice(0, 4).join(":");
}

/**
 * Rate-limit bucket key.
 *
 * Never includes the ephemeral TCP source port: a new connection must not mint
 * a fresh bucket. Authenticated callers are keyed by identity (API key hash or
 * user id); unauthenticated callers by normalized client IP (Fastify's
 * `request.ip`, which honors X-Forwarded-For only when trustProxy is on).
 */
export function buildRateLimitKey(request: {
	ip?: string;
	headers?: Record<string, unknown>;
	user?: { userId?: string };
}): string {
	const ip = normalizeRateLimitIp(request.ip);
	const headers = request.headers ?? {};
	const authHeader =
		typeof headers.authorization === "string" ? headers.authorization : "";
	const xApiKey =
		typeof headers["x-api-key"] === "string" ? (headers["x-api-key"] as string) : "";
	let apiKeyMaterial = "";
	if (authHeader.toLowerCase().startsWith("bearer ")) {
		const token = authHeader.slice(7).trim();
		if (token.startsWith("catalyst")) apiKeyMaterial = token;
	} else if (xApiKey.startsWith("catalyst")) {
		apiKeyMaterial = xApiKey.trim();
	}
	if (apiKeyMaterial) {
		const keyHash = crypto
			.createHash("sha256")
			.update(apiKeyMaterial)
			.digest("hex")
			.slice(0, 16);
		return `key:${keyHash}`;
	}
	if (request.user?.userId) {
		return `user:${request.user.userId}`;
	}
	return `ip:${ip}`;
}
