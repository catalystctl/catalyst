/**
 * Host-side dispatcher for the isolated plugin runtime (#448).
 *
 * The worker proxies every panel interaction here. Data calls resolve against
 * the real, permission-checked plugin context, so grants are enforced exactly
 * as for in-process plugins. Registration calls arrive with a handler id
 * instead of a function; the callback stays in the worker and this module
 * installs a host-side proxy that invokes it when the event fires.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PluginBackendContext } from '../types.js';
import type { PluginWorkerHost } from './plugin-worker-host.js';

/** Prototype-pollution guard for the dotted method path. */
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export interface IsolatedDispatcherOptions {
	context: PluginBackendContext;
	/** Set once the worker exists (registration happens during onLoad). */
	hostRef: { current: PluginWorkerHost | null };
	logger?: { warn?: (obj: unknown, msg?: string) => void };
}

/** The serializable request subset an isolated route handler receives. */
export function serializeIsolatedRequest(request: FastifyRequest): Record<string, unknown> {
	return {
		method: request.method,
		url: request.url,
		params: request.params ?? {},
		query: request.query ?? {},
		headers: request.headers ?? {},
		body: request.body,
		user: (request as any).user,
	};
}

/** Apply the reply state an isolated handler returned. */
export function applyIsolatedReply(reply: FastifyReply, state: unknown): FastifyReply {
	if (!state || typeof state !== 'object') return reply;
	const record = state as {
		status?: unknown;
		headers?: unknown;
		body?: unknown;
		sent?: unknown;
	};
	if (Number.isFinite(Number(record.status))) reply.status(Number(record.status));
	if (record.headers && typeof record.headers === 'object') {
		for (const [name, value] of Object.entries(record.headers as Record<string, unknown>)) {
			if (typeof value === 'string') reply.header(name, value);
		}
	}
	if (record.sent) return reply.send(record.body as any);
	return reply;
}

/** Build the dispatcher the worker host calls for every proxied method. */
export function createIsolatedDispatcher(options: IsolatedDispatcherOptions) {
	const { context, hostRef } = options;

	const invoke = async (handlerId: unknown, args: unknown[]): Promise<unknown> => {
		const host = hostRef.current;
		if (!host) throw new Error('Isolated plugin worker is not running');
		if (typeof handlerId !== 'string' || !/^h\d+$/.test(handlerId)) {
			throw new Error('Invalid isolated handler id');
		}
		return host.invoke(handlerId, args);
	};

	return async function dispatch(method: string, args: unknown[]): Promise<unknown> {
		if (typeof method !== 'string' || !method) throw new Error('Invalid plugin method');
		const segments = method.split('.');
		if (segments.some((segment) => !segment || FORBIDDEN_SEGMENTS.has(segment))) {
			throw new Error(`Plugin method "${method}" is not allowed`);
		}

		// Registration: callbacks stay in the worker, the host installs proxies.
		if (method === 'registerRoute') {
			const options = (args[0] ?? {}) as Record<string, any>;
			const handlerId = options.handlerId;
			context.registerRoute({
				...options,
				handler: async (request: FastifyRequest, reply: FastifyReply) => {
					const state = await invoke(handlerId, [serializeIsolatedRequest(request)]);
					return applyIsolatedReply(reply, state);
				},
			} as any);
			return undefined;
		}
		if (method === 'registerMiddleware') {
			// Middleware needs the live request/reply pair for every plugin
			// route; the isolated runtime has no serializable contract for it yet.
			throw new Error('registerMiddleware is not supported by the isolated runtime');
		}
		if (method === 'onWebSocketMessage') {
			const [type, spec] = args as [string, { handlerId?: string }];
			context.onWebSocketMessage(type, ((data: unknown, clientId?: string) =>
				invoke(spec?.handlerId, [data, clientId])) as any);
			return undefined;
		}
		if (method === 'scheduleTask') {
			const [cron, spec] = args as [string, { handlerId?: string }];
			context.scheduleTask(cron, (() => invoke(spec?.handlerId, [])) as any);
			return undefined;
		}
		if (method === 'on') {
			const [event, spec] = args as [string, { handlerId?: string }];
			context.on(event, ((data: unknown) => invoke(spec?.handlerId, [data])) as any);
			return undefined;
		}
		if (method === 'exposeApi') {
			const [name, spec] = args as [string, { handlerId?: string }];
			context.exposeApi(name, ((params: unknown) => invoke(spec?.handlerId, [params])) as any);
			return undefined;
		}

		// Data calls: resolve the dotted path on the real context. Prototype
		// names are blocked above; getters on the scoped DB (db.servers, …) are
		// intentionally reachable.
		let target: any = context as any;
		for (const segment of segments.slice(0, -1)) {
			if (segment.startsWith('_') || !(segment in Object(target))) {
				throw new Error(`Plugin method "${method}" is not available`);
			}
			target = target[segment];
			if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
				throw new Error(`Plugin method "${method}" is not available`);
			}
		}
		const last = segments[segments.length - 1];
		if (last.startsWith('_') || !(last in Object(target))) {
			throw new Error(`Plugin method "${method}" is not available`);
		}
		const fn = target[last];
		if (typeof fn !== 'function') {
			throw new Error(`Plugin method "${method}" is not callable`);
		}
		return fn.apply(target, Array.isArray(args) ? args : []);
	};
}
