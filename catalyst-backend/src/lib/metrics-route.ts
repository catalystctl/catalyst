export type MetricsRouteRequest = {
	routeOptions?: { url?: string };
	url?: string;
};

/**
 * Route label for Prometheus metrics. Prefer the matched route pattern so
 * path parameters (CUIDs, ids) never mint new time series; fall back to the
 * raw URL only for unmatched requests (404s), where normalizeRoute in
 * MetricsExporter strips ids.
 */
export function resolveMetricsRoute(request: MetricsRouteRequest): string {
	return request.routeOptions?.url || request.url || "";
}
