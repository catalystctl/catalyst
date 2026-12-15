import { readFileSync } from 'node:fs';

declare const __PACKAGE_VERSION__: string | undefined;

function readPackageVersion(): string {
  for (const relative of ['../package.json', './package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf-8')) as {
        version?: string;
      };
      if (typeof parsed.version === 'string') return parsed.version;
    } catch {
      // try next candidate
    }
  }
  return '0.0.0';
}

/**
 * The server version reported via MCP `serverInfo`. Injected at bundle time
 * (`__PACKAGE_VERSION__`), otherwise read from the package manifest so it
 * always matches package.json after auto-version bumps.
 */
export const PACKAGE_VERSION: string =
  typeof __PACKAGE_VERSION__ !== 'undefined' ? __PACKAGE_VERSION__ : readPackageVersion();
