import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../services/error-logger.js', () => ({
  captureSystemError: vi.fn(async () => {}),
}));

import { captureSystemError } from '../../services/error-logger.js';
import {
  createGatedHandler,
  setPluginGateEnabled,
  DEFAULT_GATE_CONFIG,
} from '../runtime/request-gate.js';

function makeReply() {
  const state: {
    statusCode: number | null;
    body: any;
    sendCount: number;
    sentStatusCode: number | null;
  } = { statusCode: null, body: null, sendCount: 0, sentStatusCode: null };
  const reply: any = {
    state,
    statusCode: 200,
    sent: false,
    headers: {} as Record<string, string>,
    header(name: string, value: string) {
      reply.headers[name] = value;
      return reply;
    },
    status(code: number) {
      state.statusCode = code;
      reply.statusCode = code;
      return reply;
    },
    send(body: any) {
      state.body = body;
      state.sendCount += 1;
      state.sentStatusCode = reply.statusCode;
      reply.sent = true;
      return reply;
    },
  };
  return reply;
}

function gateFor(name: string, overrides: Record<string, unknown> = {}) {
  const gated = createGatedHandler(
    {
      pluginName: name,
      requestTimeoutMs: 5000,
      memoryLimitMb: 1024,
      maxConcurrentRequests: 10,
      ...overrides,
    },
    async () => ({ success: true }),
  );
  setPluginGateEnabled(name, true);
  return gated;
}

describe('request-gate heap pressure', () => {
  it('defaults above normal backend heaps so healthy processes are not gated', () => {
    // 256MB tripped on routine 350MB+ backend heaps and 503d the requesting
    // plugin (e.g. cs16-admin). The threshold must stay well above that.
    expect(DEFAULT_GATE_CONFIG.memoryLimitMb).toBeGreaterThan(256);
  });

  it('never 503s on heap pressure — serves the request and warns as process-wide', async () => {
    const name = `heap-warn-${Date.now()}`;
    // memoryLimitMb 0 forces the pressure path regardless of actual heap size.
    const gated = gateFor(name, { memoryLimitMb: 0 });
    const reply = makeReply();

    const result = await gated({ url: '/x' } as any, reply);

    expect(result).toEqual({ success: true });
    expect(reply.state.statusCode).toBeNull();
    expect(captureSystemError).toHaveBeenCalledWith(
      expect.objectContaining({
        component: 'PluginGateway',
        metadata: expect.objectContaining({ pluginName: name, scope: 'process' }),
      }),
    );
    const msg = String((captureSystemError as any).mock.calls.at(-1)?.[0]?.message ?? '');
    expect(msg).toMatch(/process-wide|Backend process heap pressure/);
    expect(msg).not.toMatch(/exceeded memory limit/);
  });

  it('still enforces the concurrent-request limit', async () => {
    const name = `concurrency-${Date.now()}`;
    let release!: () => void;
    const blocker = new Promise<any>((resolve) => {
      release = () => resolve({ success: true });
    });
    const gated = createGatedHandler(
      {
        pluginName: name,
        requestTimeoutMs: 5000,
        memoryLimitMb: 0,
        maxConcurrentRequests: 1,
      },
      () => blocker,
    );
    setPluginGateEnabled(name, true);

    const first = gated({ url: '/a' } as any, makeReply());
    const secondReply = makeReply();
    await gated({ url: '/b' } as any, secondReply);

    expect(secondReply.state.statusCode).toBe(503);
    expect(secondReply.state.body?.error).toMatch(/concurrent request limit/);

    release();
    await expect(first).resolves.toEqual({ success: true });
  });

  it('denies traffic while the plugin gate is disabled', async () => {
    const name = `disabled-${Date.now()}`;
    const gated = createGatedHandler(
      {
        pluginName: name,
        requestTimeoutMs: 5000,
        memoryLimitMb: 0,
        maxConcurrentRequests: 10,
      },
      async () => ({ success: true }),
    );
    // createGatedHandler starts denied; do not enable.
    const reply = makeReply();
    await gated({ url: '/x' } as any, reply);
    expect(reply.state.statusCode).toBe(503);
    expect(reply.state.body?.error).toMatch(/disabled or unloaded/);
  });
});

describe('request-gate timeout lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears the timeout when the handler completes before the deadline', async () => {
    vi.useFakeTimers();
    const name = `early-${Date.now()}-${Math.random()}`;
    const gated = createGatedHandler(
      {
        pluginName: name,
        requestTimeoutMs: 5000,
        memoryLimitMb: 1024,
        maxConcurrentRequests: 10,
      },
      async () => ({ success: true }),
    );
    setPluginGateEnabled(name, true);

    await expect(gated({ url: '/x' } as any, makeReply())).resolves.toEqual({ success: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the concurrency slot until a timed-out handler settles', async () => {
    vi.useFakeTimers();
    const name = `timeout-slot-${Date.now()}-${Math.random()}`;
    let calls = 0;
    let release!: (value: any) => void;
    const blocker = new Promise<any>((resolve) => {
      release = resolve;
    });
    const gated = createGatedHandler(
      {
        pluginName: name,
        requestTimeoutMs: 1000,
        memoryLimitMb: 1024,
        maxConcurrentRequests: 1,
      },
      () => {
        calls += 1;
        return calls === 1 ? blocker : Promise.resolve({ success: true });
      },
    );
    setPluginGateEnabled(name, true);

    const firstReply = makeReply();
    const first = gated({ url: '/a' } as any, firstReply);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(first).resolves.toBe(firstReply);
    expect(firstReply.state.statusCode).toBe(504);

    // The 504 has been sent, but the handler is still running. The next
    // request must therefore still see the single slot as occupied.
    const secondReply = makeReply();
    await gated({ url: '/b' } as any, secondReply);
    expect(secondReply.state.statusCode).toBe(503);
    expect(calls).toBe(1);

    release({ success: true });
    await vi.advanceTimersByTimeAsync(0);

    const thirdReply = makeReply();
    await expect(gated({ url: '/c' } as any, thirdReply)).resolves.toEqual({ success: true });
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let a late handler result mutate the timed-out response', async () => {
    vi.useFakeTimers();
    const name = `late-${Date.now()}-${Math.random()}`;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const gated = createGatedHandler(
      {
        pluginName: name,
        requestTimeoutMs: 1000,
        memoryLimitMb: 1024,
        maxConcurrentRequests: 10,
      },
      async (_request, reply) => {
        await pending;
        reply.status(200).send({ late: true });
        return { late: true };
      },
    );
    setPluginGateEnabled(name, true);

    const reply = makeReply();
    const first = gated({ url: '/x' } as any, reply);
    await vi.advanceTimersByTimeAsync(1000);
    await first;

    expect(reply.state.statusCode).toBe(504);
    expect(reply.state.sendCount).toBe(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);

    expect(reply.state.statusCode).toBe(504);
    expect(reply.state.sendCount).toBe(1);
    expect(reply.state.body).toEqual({
      success: false,
      error: 'Plugin request timed out after 1000ms',
    });
  });

  it('keeps a reply reference saved through a fluent call guarded after the timeout', async () => {
    vi.useFakeTimers();
    const name = `fluent-${Date.now()}-${Math.random()}`;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let savedFromHandler: any;
    let handlerReply: any;
    const gated = createGatedHandler(
      {
        pluginName: name,
        requestTimeoutMs: 1000,
        memoryLimitMb: 1024,
        maxConcurrentRequests: 10,
      },
      async (_request, reply) => {
        handlerReply = reply;
        // As a real Fastify reply does, status() returns the reply it was called on.
        savedFromHandler = reply.status(201);
        await pending;
        return { late: true };
      },
    );
    setPluginGateEnabled(name, true);

    const reply = makeReply();
    const first = gated({ url: '/x' } as any, reply);
    await vi.advanceTimersByTimeAsync(1000);
    await first;

    // Before the deadline the fluent chain still reaches the reply.
    expect(reply.statusCode).toBe(504);
    expect(savedFromHandler).toBe(handlerReply);
    expect(savedFromHandler).not.toBe(reply);

    finish();
    await vi.advanceTimersByTimeAsync(0);

    savedFromHandler.send({ late: true });
    savedFromHandler.header('x-late', '1');
    handlerReply.status(200).send({ late: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(reply.state.statusCode).toBe(504);
    expect(reply.headers).toEqual({});
    expect(reply.state.sendCount).toBe(1);
    expect(reply.state.body).toEqual({
      success: false,
      error: 'Plugin request timed out after 1000ms',
    });
  });

  it('keeps fluent calls working before the deadline', async () => {
    const name = `fluent-ok-${Date.now()}-${Math.random()}`;
    const reply = makeReply();
    const gated = createGatedHandler(
      {
        pluginName: name,
        requestTimeoutMs: 5000,
        memoryLimitMb: 1024,
        maxConcurrentRequests: 10,
      },
      async (_request, replyArg) => {
        const fluent: any = replyArg.status(202).header('x-a', '1');
        expect(fluent).toBe(replyArg);
        return fluent.send({ ok: true });
      },
    );
    setPluginGateEnabled(name, true);

    const result = await gated({ url: '/x' } as any, reply);
    expect(result).toBe(reply);
    expect(reply.state.statusCode).toBe(202);
    expect(reply.headers).toEqual({ 'x-a': '1' });
    expect(reply.state.sendCount).toBe(1);
  });
});
