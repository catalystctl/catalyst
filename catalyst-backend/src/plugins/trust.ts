/**
 * Plugin execution-trust disclosure.
 *
 * Three execution models, and this module is their single source of truth so
 * the install flow, the enable flow and the loader cannot drift apart:
 *
 *  - `in-process`: the loader imports `backend.entry` into the panel process.
 *    It inherits the Prisma client, DATABASE_URL, the auth secrets and every
 *    native Node API. Capability grants limit what the plugin API hands it,
 *    not what its code can do.
 *  - `worker` (`runtime: "isolated"`, #448): backend code runs in a
 *    worker_threads worker with an empty JS environment and a bounded heap,
 *    and every panel interaction goes through the host's permission gates.
 *    That is runtime hygiene, NOT a security boundary: the thread shares the
 *    panel's OS process and UID, so `/proc/self/environ` (and
 *    `/proc/<ppid>/environ`) still expose the panel's secrets, and node:fs,
 *    node:net and node:child_process all work. Disclose it as server-side
 *    code (#459) with host secrets readable.
 *  - `frontend-only`: no backend code is loaded at all.
 *
 * Consumers must branch on `executionModel`; `fullProcessTrust` is true only
 * for `in-process` and cannot distinguish `worker` from `frontend-only`.
 * `hostSecretsReadable` is true for both backend execution models.
 *
 * Pure logic only (no Prisma/Fastify/fs) so it is trivially unit-testable and
 * reusable from the routes, the marketplace service and the loader.
 */

/** Where a plugin's code actually runs inside a Catalyst panel. */
export type PluginExecutionModel = 'in-process' | 'worker' | 'frontend-only';

/**
 * Whether the panel has a backend runtime whose restrictions it can enforce.
 *
 * True since the isolated worker runtime (#448): a plugin whose manifest sets
 * `runtime: "isolated"` runs in a worker thread with an empty JS environment,
 * a bounded heap, and every panel interaction proxied through the host's
 * permission gates. That is runtime hygiene, not a secret boundary — the
 * worker still shares the panel's process/UID and can read host secrets via
 * /proc (see `hostSecretsReadable`). Plugins that do not ask for isolation
 * still run in-process and keep full trust.
 */
export const LIMITED_TRUST_ENFORCEABLE = true as const;

/** Reviewer-facing execution-trust disclosure for one plugin. */
export interface PluginExecutionTrust {
  /**
   * `in-process` when backend code is imported into the panel process,
   * `worker` when it runs in the isolated worker runtime, `frontend-only`
   * when the plugin ships no backend code.
   */
  executionModel: PluginExecutionModel;
  /**
   * True when the plugin's code runs in the panel process: it inherits the
   * database connection, the authentication secrets and every native Node API,
   * and no capability grant can restrict that.
   */
  fullProcessTrust: boolean;
  /** Whether a limited-trust backend runtime exists and can be enforced. */
  limitedTrustEnforceable: typeof LIMITED_TRUST_ENFORCEABLE;
  /** `runtime` declared in plugin.json, or null when omitted/unrecognised. */
  declaredRuntime: 'legacy' | 'isolated' | null;
  /**
   * True when the manifest requests worker isolation and the loader can honour
   * it (a backend entry exists). Such a plugin runs in a worker thread instead
   * of the panel's JS context; the thread still shares the panel process/UID.
   */
  isolationRequested: boolean;
  /**
   * True whenever backend code runs on the panel host, including the
   * `runtime: "isolated"` worker. The worker's empty `env` does NOT isolate
   * host secrets: `/proc/self/environ` (same process/UID) still exposes
   * DATABASE_URL, BETTER_AUTH_SECRET and the other panel environment values.
   */
  hostSecretsReadable: boolean;
}

/** The manifest fields that decide where a plugin's code runs. */
export interface ExecutionTrustManifestInput {
  backend?: { entry?: string } | null;
  runtime?: 'legacy' | 'isolated' | null;
}

/**
 * Resolve the execution-trust disclosure for a manifest (or a partial/legacy
 * manifest payload). Never throws: an absent or malformed `backend.entry`
 * means the plugin ships no server-side code.
 */
export function summarizeExecutionTrust(
  manifest: ExecutionTrustManifestInput | null | undefined,
): PluginExecutionTrust {
  const entry = manifest?.backend?.entry;
  const hasBackend = typeof entry === 'string' && entry.trim() !== '';
  const runtime =
    manifest?.runtime === 'legacy' || manifest?.runtime === 'isolated'
      ? manifest.runtime
      : null;

  const isolated = hasBackend && runtime === 'isolated';

  return {
    executionModel: !hasBackend ? 'frontend-only' : isolated ? 'worker' : 'in-process',
    // Only an isolated worker keeps the plugin out of the panel JS context; an
    // in-process plugin inherits the database connection, the auth secrets and
    // every native Node API.
    fullProcessTrust: hasBackend && !isolated,
    limitedTrustEnforceable: LIMITED_TRUST_ENFORCEABLE,
    declaredRuntime: runtime,
    isolationRequested: isolated,
    // Any backend code runs on the panel host with the panel's UID; a worker
    // shares /proc/self/environ with the panel process.
    hostSecretsReadable: hasBackend,
  };
}
