/**
 * Plugin manifest validation + shared version constants.
 *
 * Mirrors `catalyst-backend/src/plugins/validator.ts` so `catalyst-plugin pack`
 * and template scaffolds fail with actionable messages before the panel would
 * reject the manifest at discovery time.
 */

import { isSecureLicenseUrl } from './licensing.js';
import {
  MAX_USER_PERMISSIONS,
  USER_PERMISSION_DESCRIPTION_MAX,
  USER_PERMISSION_ID_REGEX,
  USER_PERMISSION_LABEL_MAX,
} from './permissions.js';
import type { PluginManifest } from './types.js';

/**
 * Minimum Catalyst panel version the SDK and scaffolded templates target.
 * Written into `plugin.json`'s `catalystVersion` by the CLI.
 */
export const CATALYST_MIN_VERSION = '>=1.95.0';

export const PLUGIN_NAME_REGEX = /^[a-z0-9-]+$/;
export const SEMVER_REGEX = /^\d+\.\d+\.\d+$/;
export const CATALYST_VERSION_RANGE_REGEX = /^([><=]+)?\s*\d+\.\d+\.\d+$/;
const CONFIG_KEY_REGEX = /^[a-zA-Z][a-zA-Z0-9_-]{0,50}$/;
const CONTACT_HOSTNAME_REGEX = /^[a-z0-9.-]{1,253}$/i;
const PERMISSION_DESCRIPTION_MAX = 200;

/** Collect human-readable validation errors (empty array = valid). */
export function collectManifestErrors(data: unknown): string[] {
  const errors: string[] = [];
  const fail = (path: string, message: string) => errors.push(`${path || 'manifest'}: ${message}`);

  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return ['manifest: must be a JSON object'];
  }
  const m = data as Record<string, any>;

  if (typeof m.name !== 'string' || m.name.length < 1 || m.name.length > 50 || !PLUGIN_NAME_REGEX.test(m.name)) {
    fail('name', 'must be 1-50 lowercase alphanumeric characters or hyphens');
  }
  if (typeof m.version !== 'string' || !SEMVER_REGEX.test(m.version)) {
    fail('version', 'must follow semver (e.g. 1.0.0)');
  }
  const bounded = (key: string, min: number, max: number) => {
    if (typeof m[key] !== 'string' || m[key].length < min || m[key].length > max) {
      fail(key, `must be a string of ${min}-${max} characters`);
    }
  };
  bounded('displayName', 1, 100);
  bounded('description', 1, 500);
  bounded('author', 1, 100);
  if (typeof m.catalystVersion !== 'string' || !CATALYST_VERSION_RANGE_REGEX.test(m.catalystVersion)) {
    fail('catalystVersion', 'must be a semver range such as ">=1.95.0"');
  }

  if (!Array.isArray(m.permissions) || m.permissions.some((p: unknown) => typeof p !== 'string')) {
    fail('permissions', 'must be an array of permission strings');
  } else if (m.permissionDescriptions !== undefined) {
    if (typeof m.permissionDescriptions !== 'object' || m.permissionDescriptions === null || Array.isArray(m.permissionDescriptions)) {
      fail('permissionDescriptions', 'must be an object mapping permission tokens to descriptions');
    } else {
      const declared = new Set(m.permissions as string[]);
      for (const [key, value] of Object.entries(m.permissionDescriptions as Record<string, unknown>)) {
        if (!declared.has(key)) {
          fail(`permissionDescriptions.${key}`, 'is not declared in "permissions"');
        }
        if (typeof value !== 'string' || value.length < 1 || value.length > PERMISSION_DESCRIPTION_MAX) {
          fail(`permissionDescriptions.${key}`, `must be a string of 1-${PERMISSION_DESCRIPTION_MAX} characters`);
        }
      }
    }
  }

  if (m.userPermissions !== undefined) {
    if (!Array.isArray(m.userPermissions)) {
      fail('userPermissions', 'must be an array');
    } else {
      if (m.userPermissions.length > MAX_USER_PERMISSIONS) {
        fail('userPermissions', `may declare at most ${MAX_USER_PERMISSIONS} entries`);
      }
      const seen = new Set<string>();
      m.userPermissions.forEach((entry: any, index: number) => {
        const at = `userPermissions[${index}]`;
        if (!entry || typeof entry !== 'object') {
          fail(at, 'must be an object');
          return;
        }
        if (typeof entry.id !== 'string' || !USER_PERMISSION_ID_REGEX.test(entry.id) || entry.id === '*') {
          fail(`${at}.id`, 'must be 1-64 characters of letters, digits, "_", "." or "-" (and not "*")');
        } else if (seen.has(entry.id)) {
          fail(`${at}.id`, `duplicate user permission "${entry.id}"`);
        } else {
          seen.add(entry.id);
        }
        if (typeof entry.label !== 'string' || entry.label.length < 1 || entry.label.length > USER_PERMISSION_LABEL_MAX) {
          fail(`${at}.label`, `must be 1-${USER_PERMISSION_LABEL_MAX} characters`);
        }
        if (
          entry.description !== undefined &&
          (typeof entry.description !== 'string' ||
            entry.description.length < 1 ||
            entry.description.length > USER_PERMISSION_DESCRIPTION_MAX)
        ) {
          fail(`${at}.description`, `must be 1-${USER_PERMISSION_DESCRIPTION_MAX} characters`);
        }
        if (entry.scope !== undefined && entry.scope !== 'panel' && entry.scope !== 'server') {
          fail(`${at}.scope`, 'must be "panel" or "server"');
        }
      });
    }
  }

  const entryBlock = (key: 'backend' | 'frontend') => {
    if (m[key] === undefined) return;
    if (typeof m[key] !== 'object' || m[key] === null || Array.isArray(m[key])) {
      fail(key, 'must be an object');
      return;
    }
    if (typeof m[key].entry !== 'string' || !m[key].entry) {
      fail(`${key}.entry`, 'must be a non-empty relative path');
    }
    if (key === 'frontend') {
      for (const flag of ['hasTabs', 'hasComponents']) {
        if (m.frontend[flag] !== undefined && typeof m.frontend[flag] !== 'boolean') {
          fail(`frontend.${flag}`, 'must be a boolean');
        }
      }
    }
  };
  entryBlock('backend');
  entryBlock('frontend');

  if (m.runtime !== undefined && m.runtime !== 'legacy' && m.runtime !== 'isolated') {
    fail('runtime', 'must be "legacy" or "isolated"');
  }
  if (m.storageEngine !== undefined && m.storageEngine !== 'legacy' && m.storageEngine !== 'dedicated') {
    fail('storageEngine', 'must be "legacy" or "dedicated"');
  }

  if (m.dependencies !== undefined) {
    if (typeof m.dependencies !== 'object' || m.dependencies === null || Array.isArray(m.dependencies)) {
      fail('dependencies', 'must be an object');
    } else {
      for (const [name, version] of Object.entries(m.dependencies as Record<string, unknown>)) {
        if (typeof version !== 'string' || !SEMVER_REGEX.test(version)) {
          fail(`dependencies.${name}`, 'version must follow semver format (e.g. 1.0.0)');
        }
      }
    }
  }

  if (m.config !== undefined) {
    if (typeof m.config !== 'object' || m.config === null || Array.isArray(m.config)) {
      fail('config', 'must be an object');
    } else {
      for (const key of Object.keys(m.config as Record<string, unknown>)) {
        if (!CONFIG_KEY_REGEX.test(key)) {
          fail(`config.${key}`, 'config keys must be alphanumeric with optional hyphens/underscores, max 50 chars');
        }
      }
    }
  }

  if (m.events !== undefined) {
    if (typeof m.events !== 'object' || m.events === null || Array.isArray(m.events)) {
      fail('events', 'must be an object');
    } else {
      for (const [name, def] of Object.entries(m.events as Record<string, any>)) {
        if (!def || typeof def !== 'object' || typeof def.payload !== 'object' || def.payload === null) {
          fail(`events.${name}`, 'must declare a payload object');
        }
      }
    }
  }

  if (m.authProviders !== undefined) {
    if (!Array.isArray(m.authProviders) || m.authProviders.length > 8) {
      fail('authProviders', 'must be an array of at most 8 providers');
    } else {
      m.authProviders.forEach((provider: any, index: number) => {
        const at = `authProviders[${index}]`;
        if (typeof provider?.id !== 'string' || provider.id.length < 1 || provider.id.length > 32) {
          fail(`${at}.id`, 'must be 1-32 characters');
        }
        if (typeof provider?.label !== 'string' || provider.label.length < 1 || provider.label.length > 64) {
          fail(`${at}.label`, 'must be 1-64 characters');
        }
        if (
          provider?.authorizePath !== undefined &&
          (typeof provider.authorizePath !== 'string' || !/^\/?[a-zA-Z0-9/_-]{1,120}$/.test(provider.authorizePath))
        ) {
          fail(`${at}.authorizePath`, 'must be a relative path');
        }
      });
    }
  }

  if (m.licensing !== undefined) {
    const lic = m.licensing;
    if (!lic || typeof lic !== 'object' || Array.isArray(lic)) {
      fail('licensing', 'must be an object');
    } else {
      if (typeof lic.licenseServer !== 'string' || !isSecureLicenseUrl(lic.licenseServer)) {
        fail('licensing.licenseServer', 'must be an https URL (http is accepted only for localhost / 127.0.0.1)');
      }
      if (lic.buyUrl !== undefined && (typeof lic.buyUrl !== 'string' || !isSecureLicenseUrl(lic.buyUrl))) {
        fail('licensing.buyUrl', 'must be an https URL');
      }
      if (lic.contact !== undefined) {
        if (
          !Array.isArray(lic.contact) ||
          lic.contact.length > 8 ||
          lic.contact.some((host: unknown) => typeof host !== 'string' || !CONTACT_HOSTNAME_REGEX.test(host))
        ) {
          fail('licensing.contact', 'must be an array of at most 8 bare hostnames');
        }
      }
      if (lic.encrypted !== undefined && typeof lic.encrypted !== 'boolean') {
        fail('licensing.encrypted', 'must be a boolean');
      }
      if (lic.failMode !== undefined && lic.failMode !== 'closed' && lic.failMode !== 'open') {
        fail('licensing.failMode', 'must be "closed" or "open"');
      }
      if (
        lic.cacheTtlHours !== undefined &&
        (!Number.isInteger(lic.cacheTtlHours) || lic.cacheTtlHours < 1 || lic.cacheTtlHours > 8760)
      ) {
        fail('licensing.cacheTtlHours', 'must be an integer between 1 and 8760');
      }
    }
  }

  return errors;
}

/**
 * Validate a plugin manifest; returns it typed, or throws an Error listing
 * every problem found.
 */
export function validatePluginManifest(data: unknown): PluginManifest {
  const errors = collectManifestErrors(data);
  if (errors.length > 0) {
    throw new Error(`Invalid plugin.json:\n  - ${errors.join('\n  - ')}`);
  }
  return data as PluginManifest;
}
