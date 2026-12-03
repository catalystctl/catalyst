/**
 * Plugin execution-trust disclosure.
 *
 * The loader refuses `runtime: "isolated"` and imports every enabled
 * `backend.entry` into the panel process (see `PluginLoader.loadPlugin` and
 * `PluginLoader.activatePlugin`). Backend plugin code therefore runs with the
 * panel's own privileges: the Prisma client and its connection string, the
 * authentication secrets in the process environment, and every native Node.js
 * API. The capability grants an admin reviews at enable time are enforced by
 * the host at the plugin API boundary — they limit what the panel hands the
 * plugin, not what the plugin's code can do to the process.
 *
 * Two conclusions follow, and this module is their single source of truth so
 * the install flow, the enable flow and the loader cannot drift apart:
 *
 *  1. A plugin that ships backend code is fully trusted code. That is a
 *     property of the loader, not of the manifest, so no manifest field can
 *     opt out of it.
 *  2. No process boundary exists, so a "limited trust" backend plugin cannot
 *     be enforced today. Claiming otherwise (by honouring a manifest's
 *     isolation request) would be a security claim the runtime cannot keep.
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
 * `runtime: "isolated"` runs in a worker thread with an empty environment, a
 * bounded heap, and every panel interaction proxied through the host's
 * permission gates. Plugins that do not ask for isolation still run
 * in-process and keep full trust.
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
   * it (a backend entry exists). Such a plugin runs in the isolated worker
   * runtime instead of the panel process.
   */
  isolationRequested: boolean;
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
    // Only an isolated worker keeps the plugin out of the panel process; an
    // in-process plugin still inherits the database connection, the auth
    // secrets and every native Node API.
    fullProcessTrust: hasBackend && !isolated,
    limitedTrustEnforceable: LIMITED_TRUST_ENFORCEABLE,
    declaredRuntime: runtime,
    isolationRequested: isolated,
  };
}
