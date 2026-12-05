/**
 * Version strings reach the panel in two shapes:
 *
 *   - bare          `1.95.0`  — the panel's package.json and the agent's
 *                               CARGO_PKG_VERSION
 *   - release tag   `v1.95.0` — a GitHub `tag_name` (`latestVersion` on the
 *                               update-check responses)
 *
 * Every surface that prints its own `v` must strip the incoming one first,
 * otherwise a tag renders as `vv1.95.0` (the node detail badge did exactly
 * that). Keep the prefix handling here so the two shapes stay interchangeable.
 */

/** The version without a leading `v`/`V`; empty string when there is none. */
export function stripVersionPrefix(version: string | null | undefined): string {
  return String(version ?? '')
    .trim()
    .replace(/^v/i, '');
}

/** `v1.95.0` from either shape; empty string when there is no version. */
export function formatVersionTag(version: string | null | undefined): string {
  const bare = stripVersionPrefix(version);
  return bare ? `v${bare}` : '';
}

/** Compare semver-like versions. Returns true if `current` is behind `latest`. */
export function isVersionBehind(
  current: string | null | undefined,
  latest: string | null | undefined,
): boolean {
  if (!current || !latest) return false;
  const cur = stripVersionPrefix(current).split('.').map(Number);
  const lat = stripVersionPrefix(latest).split('.').map(Number);
  for (let i = 0; i < Math.max(cur.length, lat.length); i++) {
    const c = cur[i] || 0;
    const l = lat[i] || 0;
    if (l > c) return true;
    if (l < c) return false;
  }
  return false;
}
