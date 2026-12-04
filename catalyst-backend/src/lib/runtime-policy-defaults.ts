/**
 * Explicit runtime profile for newly created templates (issue #433).
 *
 * `RuntimePolicy::from_template` (catalyst-agent/src/runtime_policy.rs) starts
 * from `RuntimePolicy::legacy()` and applies `features.runtime` on top, so a
 * template stored without a runtime policy silently inherits the JVM, EULA,
 * SteamCMD and Steam-compatibility behaviour that was designed for templates
 * predating `features.runtime`. A template author could not see which of those
 * behaviours a new template would get, and the choice was never recorded.
 *
 * The create route therefore stores the legacy-equivalent policy *explicitly*
 * whenever the caller declares none. The agent behaviour is unchanged — the
 * values below are exactly the ones `RuntimePolicy::legacy()` applies — but the
 * decision is now part of the template instead of an accident of the parser.
 *
 * Only templates created from now on are affected: the update route, every
 * import path and every existing row keep whatever they stored, so servers that
 * depend on the implicit defaults are untouched.
 *
 * `tests/shared/runtime-policy-legacy-defaults.json` carries the same policy
 * and is read by the backend, agent and panel tests so the three
 * implementations cannot drift.
 */

export interface LegacyRuntimePolicy {
  /** Directories created under the server data dir before launch. */
  directories: string[];
  javaMemory: { enabled: boolean };
  eula: { enabled: boolean };
  steamcmd: { retryOnSelfUpdate: boolean; maxAttempts: number };
  steamCompat: { implicitDefaults: boolean };
}

/**
 * A fresh copy of the legacy-equivalent policy. Callers store the result, so
 * every call must return a new object rather than a shared constant.
 */
export function legacyRuntimePolicyDefaults(): LegacyRuntimePolicy {
  return {
    directories: [],
    javaMemory: { enabled: true },
    eula: { enabled: true },
    steamcmd: { retryOnSelfUpdate: true, maxAttempts: 2 },
    steamCompat: { implicitDefaults: true },
  };
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether the caller made a runtime decision. `undefined`, `null` and an empty
 * object are "no decision": the agent would fall back to the migration defaults
 * for every field. Anything else is a value the caller chose (including a
 * malformed one) and is stored verbatim.
 */
function declaresRuntimePolicy(runtime: unknown): boolean {
  if (runtime === undefined || runtime === null) return false;
  if (isPlainObject(runtime)) return Object.keys(runtime).length > 0;
  return true;
}

/**
 * Template features to store on create: the caller's features, plus an explicit
 * runtime profile when the caller declared none.
 *
 * Non-object `features` (a string, an array, `null`) are treated as absent —
 * the panel sends an object, and spreading anything else would store index keys.
 */
export function withExplicitRuntimePolicy(features: unknown): Record<string, any> {
  const next: Record<string, any> = isPlainObject(features) ? { ...features } : {};
  if (!declaresRuntimePolicy(next.runtime)) {
    next.runtime = legacyRuntimePolicyDefaults();
  }
  return next;
}
