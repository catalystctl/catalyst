/**
 * Access to the standalone catalystctl/catalyst-plugins checkout.
 *
 * Plugin-owned tests must not break collection or typechecking on a fresh
 * clone of this repository, where the sibling checkout does not exist. Tests
 * resolve the checkout from CATALYST_PLUGINS_DIR (default: ../../catalyst-plugins
 * from the repository root) and skip when it is absent.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PLUGIN_ROOT = process.env.CATALYST_PLUGINS_DIR
  ? path.resolve(process.env.CATALYST_PLUGINS_DIR)
  : path.resolve(__dirname, '../../../../catalyst-plugins');

export function pluginPath(...segments: string[]): string {
  return path.join(PLUGIN_ROOT, ...segments);
}

export function hasPluginFile(...segments: string[]): boolean {
  return existsSync(pluginPath(...segments));
}

export async function loadPluginModule<T = unknown>(...segments: string[]): Promise<T> {
  const file = pluginPath(...segments);
  if (!existsSync(file)) {
    throw new Error(`catalyst-plugins checkout missing: ${file}`);
  }
  return (await import(pathToFileURL(file).href)) as T;
}
