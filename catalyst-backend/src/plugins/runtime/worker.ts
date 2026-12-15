/**
 * Isolated backend-plugin worker.
 *
 * Loads a plugin's backend entry inside a worker thread so plugin code does not
 * inherit the panel process's environment, database connection or native
 * handles (#448). Everything the plugin may do with the panel is a call back to
 * the host over IPC, where the existing permission gates apply (the scoped
 * database wrapper, capability facades and live grants).
 *
 * Callbacks a plugin registers (route handlers, middleware, tasks, event
 * handlers, websocket handlers, exposed APIs) stay in this worker; the host
 * receives an id and calls back when the event fires. Requests and replies are
 * plain JSON data — Fastify's live request/reply objects never cross the
 * boundary, so plugins in this runtime use the serializable subset documented
 * in the SDK.
 */
import { parentPort, workerData, isMainThread } from 'worker_threads';
import type { PluginManifest } from '../types.js';

/**
 * Kept local so this entry only imports `node:` builtins: it must load in a
 * bare worker (type stripping in dev, compiled JS in production) without the
 * panel's module graph.
 */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : String(error);
}

if (isMainThread) {
  throw new Error('worker.ts should only be run inside a worker thread');
}

interface WorkerCallMessage {
  type: 'call';
  method: string;
  args: any[];
  requestId: string;
}

interface WorkerInvokeMessage {
  type: 'invoke';
  handlerId: string;
  args: any[];
  requestId: string;
}

interface WorkerResultMessage {
  type: 'result';
  requestId: string;
  data?: any;
  error?: string;
}

interface WorkerLogMessage {
  type: 'log';
  level: string;
  args: any[];
}

const { manifest, entryPath } = workerData as {
  manifest: PluginManifest;
  entryPath: string;
};

if (!parentPort) {
  throw new Error('worker.ts requires a parentPort for IPC');
}
const port = parentPort;

/** Local callbacks registered by the plugin, addressed by id from the host. */
const handlers = new Map<string, (...args: any[]) => any>();
let handlerSeq = 0;

function registerHandler(handler: unknown): string {
  const id = `h${++handlerSeq}`;
  handlers.set(id, handler as (...args: any[]) => any);
  return id;
}

const METHOD_TIMEOUT_MS = 30_000;

/** Call one host method; the host applies the plugin's live permission gates. */
function callHost(method: string, args: unknown[], timeoutMs = METHOD_TIMEOUT_MS): Promise<any> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise((resolve, reject) => {
    const onMessage = (msg: WorkerCallMessage | WorkerResultMessage) => {
      if (msg.type !== 'result' || msg.requestId !== requestId) return;
      port.removeListener('message', onMessage);
      clearTimeout(timer);
      if (msg.error) reject(new Error(msg.error));
      else resolve(msg.data);
    };
    const timer = setTimeout(() => {
      port.removeListener('message', onMessage);
      reject(new Error(`Plugin host method "${method}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    port.on('message', onMessage);
    port.postMessage({ type: 'call', method, args, requestId } satisfies WorkerCallMessage);
  });
}

/**
 * Registration methods take callbacks, which cannot be structured-cloned.
 * The callback stays here and the host receives its id.
 */
const CALLBACK_METHODS: Record<string, (args: any[]) => { method: string; args: any[] }> = {
  registerRoute: ([options]) => ({
    method: 'registerRoute',
    args: [{ ...options, handler: undefined, handlerId: registerHandler(options?.handler) }],
  }),
  registerMiddleware: ([handler, options]) => ({
    method: 'registerMiddleware',
    args: [{ ...(options ?? {}), handlerId: registerHandler(handler) }],
  }),
  onWebSocketMessage: ([type, handler]) => ({
    method: 'onWebSocketMessage',
    args: [type, { handlerId: registerHandler(handler) }],
  }),
  scheduleTask: ([cron, handler]) => ({
    method: 'scheduleTask',
    args: [cron, { handlerId: registerHandler(handler) }],
  }),
  on: ([event, handler]) => ({
    method: 'on',
    args: [event, { handlerId: registerHandler(handler) }],
  }),
  exposeApi: ([name, handler]) => ({
    method: 'exposeApi',
    args: [name, { handlerId: registerHandler(handler) }],
  }),
};

/** Resolve a dotted path (`db.servers.findMany`) into the context proxy. */
function contextProxy(): any {
  const make = (path: string[]): any =>
    new Proxy(() => {}, {
      get(_target, prop) {
        if (prop === 'then') return undefined; // not a promise
        if (prop === 'manifest') return manifest;
        return make([...path, String(prop)]);
      },
      apply(_target, _thisArg, args: any[]) {
        const method = path.join('.');
        const registration = CALLBACK_METHODS[method];
        if (registration) {
          const rewritten = registration(args);
          return callHost(rewritten.method, rewritten.args);
        }
        return callHost(method, args);
      },
    });
  return make([]);
}

const context: any = contextProxy();

/** Reply object handed to isolated route handlers (serializable subset). */
function createReplyRecorder() {
  const state: { status: number; headers: Record<string, string>; body: unknown; sent: boolean } = {
    status: 200,
    headers: {},
    body: undefined,
    sent: false,
  };
  const reply: any = {
    get sent() {
      return state.sent;
    },
    code(value: number) {
      state.status = value;
      return reply;
    },
    status(value: number) {
      state.status = value;
      return reply;
    },
    header(name: string, value: string) {
      state.headers[name] = String(value);
      return reply;
    },
    headers(values: Record<string, string>) {
      Object.assign(state.headers, values);
      return reply;
    },
    type(value: string) {
      state.headers['content-type'] = value;
      return reply;
    },
    send(body?: unknown) {
      state.body = body;
      state.sent = true;
      return reply;
    },
    json(body?: unknown) {
      state.headers['content-type'] = 'application/json';
      state.body = body;
      state.sent = true;
      return reply;
    },
  };
  return { reply, state };
}

async function invokeHandler(handlerId: string, args: any[]) {
  const handler = handlers.get(handlerId);
  if (!handler) throw new Error(`Plugin handler "${handlerId}" is not registered`);
  if (!handlerId.startsWith('h')) throw new Error('Invalid handler id');

  // Route handlers receive (request, reply) and use the reply recorder.
  if (args.length === 1 && args[0] && typeof args[0] === 'object' && 'method' in args[0] && 'url' in args[0]) {
    const { reply, state } = createReplyRecorder();
    const returned = await handler(args[0], reply);
    if (!state.sent && returned !== undefined) {
      state.body = returned;
      state.sent = true;
    }
    return state;
  }
  return handler(...args);
}

function postResult(requestId: string, data?: unknown, error?: string) {
  port.postMessage({ type: 'result', requestId, data, error } satisfies WorkerResultMessage);
}

port.on('message', (msg: WorkerInvokeMessage | { type: 'shutdown' }) => {
  if (msg.type === 'shutdown') {
    process.exit(0);
  }
  if (msg.type !== 'invoke') return;
  Promise.resolve()
    .then(() => invokeHandler(msg.handlerId, msg.args))
    .then(
      (data) => postResult(msg.requestId, data),
      (error) => postResult(msg.requestId, undefined, describeError(error)),
    );
});

async function init() {
  try {
    const module = await import(/* @vite-ignore */ entryPath);
    const plugin = module.default || module;

    // Lifecycle hooks are invoked by the host with `invoke`, so keep them here.
    for (const hook of ['onLoad', 'onEnable', 'onDisable', 'onUnload'] as const) {
      if (typeof plugin?.[hook] === 'function') {
        handlers.set(`lifecycle:${hook}`, plugin[hook].bind(plugin));
      }
    }

    if (typeof plugin?.onLoad === 'function') {
      await plugin.onLoad(context);
    }

    port.postMessage({ type: 'initialized' });
  } catch (err: any) {
    port.postMessage({
      type: 'error',
      error: describeError(err),
      stack: err?.stack,
    });
  }
}

void init();
