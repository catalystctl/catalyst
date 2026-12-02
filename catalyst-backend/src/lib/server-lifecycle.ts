/**
 * Pure domain rules for the server creation/clone lifecycle.
 *
 * These used to live in `routes/servers/_helpers.ts`, so the clone service had
 * to import the HTTP route module to reach them. They have no Fastify,
 * database or mail dependency, which keeps the service layer on the domain
 * side of the boundary. `_helpers.ts` re-exports them for the route modules
 * that still import them by name.
 *
 * - the owner permission preset granted on create/clone/ownership transfer
 * - database identifier generation and validation for provisioned databases
 * - template-variable rule evaluation (Laravel rule semantics used by eggs)
 */

import { randomBytes } from "crypto";

export const DEFAULT_PERMISSION_PRESETS = {
  readOnly: [
    "server.read",
    "alert.read",
    "console.read",
    "file.read",
    "database.read",
  ],
  power: [
    "server.read",
    "server.start",
    "server.stop",
    "server.kill",
    "server.install",
    "server.reinstall",
    "server.rebuild",
    "alert.read",
    "alert.create",
    "alert.update",
    "console.read",
    "console.write",
    "file.read",
    "file.write",
    "database.read",
    "database.create",
    "database.rotate",
    "database.delete",
    "backup.read",
    "backup.create",
    "backup.restore",
    "backup.delete",
    "backup.download",
  ],
  full: [
    "server.read",
    "server.start",
    "server.stop",
    "server.kill",
    "server.install",
    "server.reinstall",
    "server.rebuild",
    "server.update",
    "server.network",
    "server.storage",
    "server.archive",
    "server.migrate",
    "server.transfer",
    "server.schedule",
    "server.clone",
    "mods.manage",
    "plugins.manage",
    "alert.read",
    "alert.create",
    "alert.update",
    "alert.delete",
    "console.read",
    "console.write",
    "file.read",
    "file.write",
    "database.read",
    "database.create",
    "database.rotate",
    "database.delete",
    "backup.read",
    "backup.create",
    "backup.restore",
    "backup.delete",
    "backup.download",
    "server.delete",
  ],
};

/** Permissions granted to the server owner on create/clone/ownership transfer. */
export const OWNER_SERVER_PERMISSIONS = [
  ...DEFAULT_PERMISSION_PRESETS.full,
] as const;

export const generateSafeIdentifier = (prefix: string, length = 10) => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  // Generate unbiased random values by using rejection sampling
  // Get enough bytes to fill the length with proper rejection sampling
  const randomBytesNeeded = Math.ceil(length * 256 / 252); // 252 = largest multiple of 36 <= 255
  const bytes = randomBytes(randomBytesNeeded);
  let id = "";
  let byteIndex = 0;
  while (id.length < length && byteIndex < bytes.length) {
    const value = bytes[byteIndex++];
    // Use rejection sampling: only use values 0-251 (evenly divisible by 36)
    // This removes the bias from using modulo on 0-255
    if (value < 252) {
      id += alphabet[value % 36];
    }
  }
  // Fallback: if we somehow didn't get enough valid bytes, pad with random chars
  while (id.length < length) {
    const byte = randomBytes(1)[0];
    if (byte < 252) {
      id += alphabet[byte % 36];
    }
  }
  return `${prefix}${id}`;
};

export const isValidDatabaseIdentifier = (value: string) => {
  return /^[a-z][a-z0-9_]+$/.test(value) && value.length >= 3 && value.length <= 32;
};

/**
 * Evaluate a template-variable rule against a value (Laravel rule semantics,
 * which imported Pterodactyl eggs rely on). Returns an error message or null.
 *
 * `between:min,max` follows Laravel: numeric range for numeric/integer rules,
 * string-length range otherwise (e.g. MC_VERSION "1.21.1" with
 * required|string|between:3,15 is valid, not a numeric range).
 */
export const validateVariableRule = (
    value: string,
    rule: string,
    allRules: string[] = []
  ): string | null => {
    const [name, ...rest] = rule.split(":");
    const param = rest.join(":");
    switch (name) {
      case "between": {
        const [minStr, maxStr] = param.split(",");
        const min = Number(minStr);
        const max = Number(maxStr);
        if (Number.isNaN(min) || Number.isNaN(max) || min > max) {
          return null; // malformed rule — leave enforcement to other rules
        }
        const isNumericRule = allRules.includes("numeric") || allRules.includes("integer");
        if (isNumericRule) {
          const num = Number(value);
          if (Number.isNaN(num) || num < min || num > max) {
            return `Must be between ${min} and ${max}`;
          }
          return null;
        }
        const length = value.length;
        if (length < min || length > max) {
          return `Must be between ${min} and ${max} characters`;
        }
        return null;
      }
      case "regex": {
        // SECURITY: regex rules run on user-supplied values synchronously on
        // the event loop. Cap value and pattern length to bound worst-case
        // backtracking cost, and reject obviously dangerous constructs.
        if (value.length > 4096) {
          return `Invalid format`;
        }
        // Ptero eggs wrap patterns in /.../ delimiters; strip them.
        let pattern = param;
        if (pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
          pattern = pattern.slice(1, -1);
        }
        if (pattern.length > 256 || /(\+|\*)\)[+*{]|\(\?[=:!]/.test(pattern)) {
          return `Invalid rule configuration`;
        }
        try {
          const re = new RegExp(pattern);
          if (!re.test(value)) {
            return `Invalid format`;
          }
        } catch {
          return `Invalid rule configuration`;
        }
        return null;
      }
      case "in": {
        const allowed = param.split(",");
        if (!allowed.includes(value)) {
          return `Must be one of: ${allowed.join(", ")}`;
        }
        return null;
      }
      default:
        return null;
    }
  };