import { describe, expect, it } from 'vitest';
import { formatVersionTag, isVersionBehind, stripVersionPrefix } from '../version';

/**
 * The panel meets two version shapes: bare (`1.95.0`, from package.json and the
 * agent's CARGO_PKG_VERSION) and release tags (`v1.95.0`, from GitHub
 * `tag_name`). Rendering a `v` in front of a tag printed `vv1.93.7` on the node
 * detail page, so every prefix decision goes through these helpers.
 */
describe('version formatting', () => {
  it('strips a leading v in either case and leaves a bare version alone', () => {
    expect(stripVersionPrefix('v1.93.7')).toBe('1.93.7');
    expect(stripVersionPrefix('V1.93.7')).toBe('1.93.7');
    expect(stripVersionPrefix('1.93.7')).toBe('1.93.7');
    expect(stripVersionPrefix(' v1.93.7 ')).toBe('1.93.7');
    expect(stripVersionPrefix(null)).toBe('');
    expect(stripVersionPrefix(undefined)).toBe('');
  });

  it('renders exactly one leading v whatever the input shape', () => {
    expect(formatVersionTag('v1.93.7')).toBe('v1.93.7');
    expect(formatVersionTag('1.93.7')).toBe('v1.93.7');
    expect(formatVersionTag('V1.93.7')).toBe('v1.93.7');
    expect(formatVersionTag(null)).toBe('');
    // Idempotent: formatting an already-formatted tag cannot double the prefix.
    expect(formatVersionTag(formatVersionTag('1.93.7'))).toBe('v1.93.7');
  });

  it('compares across the two shapes', () => {
    expect(isVersionBehind('1.93.7', 'v1.94.0')).toBe(true);
    expect(isVersionBehind('v1.93.7', '1.94.0')).toBe(true);
    expect(isVersionBehind('1.95.0', 'v1.95.0')).toBe(false);
    expect(isVersionBehind('1.96.0', 'v1.95.0')).toBe(false);
    expect(isVersionBehind('1.9.0', '1.10.0')).toBe(true);
  });

  it('treats a missing side as "nothing to report" rather than outdated', () => {
    expect(isVersionBehind(null, 'v1.95.0')).toBe(false);
    expect(isVersionBehind('1.90.0', null)).toBe(false);
  });
});
