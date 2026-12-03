/**
 * Template operator guides (issue #450).
 *
 * A template may carry an overview: Markdown that documents the game — how
 * players join, which settings matter, what to back up before an update. It is
 * maintained next to the template (a README beside the egg in a repository) and
 * shown as an Overview tab on the server overview, only when it has content.
 *
 * The text is rendered as Markdown in the panel, never as HTML, and it is
 * capped so one template cannot bloat every server payload that embeds it.
 */

/** Upper bound for a stored overview: a guide, not a documentation site. */
export const MAX_OVERVIEW_LENGTH = 64 * 1024;

/** File names an import reads as the overview, in order of preference. */
export const OVERVIEW_FILE_NAMES = ['README.md', 'readme.md', 'README.markdown', 'OVERVIEW.md'] as const;

/**
 * Normalize an overview value from a request body or a repository file:
 * - `undefined` means "not provided" and is returned as such (leave the stored
 *   value alone on update);
 * - `null` or blank text clears it;
 * - a non-string value is rejected with an error the route turns into a 400.
 */
export function normalizeOverview(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new Error('overview must be a string');
  }
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (!text) return null;
  if (text.length > MAX_OVERVIEW_LENGTH) {
    throw new Error(`overview must be at most ${MAX_OVERVIEW_LENGTH} characters`);
  }
  return text;
}

/** True when a template's overview has content worth a tab. */
export function hasOverview(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The directory of a repository file path (`a/b/c.json` -> `a/b`). */
export function directoryOf(filePath: string): string {
  const index = filePath.lastIndexOf('/');
  return index === -1 ? '' : filePath.slice(0, index);
}

/**
 * The overview file that sits beside a repository egg (`games/x/egg-y.json` ->
 * `games/x/README.md`), as a repo-relative path, or null when the tree has
 * none.
 */
export function findOverviewFile(
  treePaths: readonly string[],
  eggPath: string,
): string | null {
  const dir = directoryOf(eggPath);
  const prefix = dir ? `${dir}/` : '';
  for (const name of OVERVIEW_FILE_NAMES) {
    const candidate = `${prefix}${name}`;
    if (treePaths.includes(candidate)) return candidate;
  }
  return null;
}
