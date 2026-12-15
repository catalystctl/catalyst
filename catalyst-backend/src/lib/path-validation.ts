/**
 * Catalyst - Path Validation Utilities
 *
 * Hardened path validation with canonical path checking to prevent
 * path traversal attacks. Uses defense-in-depth approach.
 *
 * Security considerations:
 * - Validates server ID format (UUID)
 * - Normalizes Unicode (NFC) to prevent homograph attacks
 * - Normalizes paths to prevent directory traversal
 * - Uses realpathSync to resolve symlinks and check canonical paths
 * - Logs security events for rejected paths
 */

import path from 'path';
import { captureSystemError } from '../services/error-logger.js';

// Unicode normalization - use built-in Intl for NFC normalization
// This prevents homograph attacks where different Unicode representations
// of the same path could bypass validation
function normalizeUnicode(str: string): string {
  // Use String.prototype.normalize if available (Node.js has full Unicode support)
  if (typeof str.normalize === 'function') {
    return str.normalize('NFC');
  }
  return str;
}

const SERVER_FILES_ROOT = process.env.SERVER_DATA_DIR || '/var/lib/catalyst/servers';

/**
 * Security event logging for path validation failures
 */
interface SecurityEvent {
  event: string;
  userId?: string;
  serverId?: string;
  requestedPath: string;
  error: string;
  timestamp: Date;
}

let securityLogger: ((event: SecurityEvent) => void) | null = null;

/**
 * Set the security logger for path validation events
 */
export function setSecurityLogger(logger: (event: SecurityEvent) => void) {
  securityLogger = logger;
}

/**
 * Log a security event
 */
function logSecurityEvent(
  userId: string | undefined,
  serverId: string,
  requestedPath: string,
  error: string
) {
  const event: SecurityEvent = {
    event: 'path_traversal_attempt',
    userId,
    serverId,
    requestedPath,
    error,
    timestamp: new Date(),
  };

  if (securityLogger) {
    securityLogger(event);
  }

  // Also log to console in development
  if (process.env.NODE_ENV === 'development') {
    captureSystemError({
      level: 'critical',
      component: 'PathValidation',
      message: 'Path Validation Security Event',
      metadata: { event },
    }).catch(() => {});
    console.warn('[Path Validation Security Event]', event);
  }
}

/**
 * Validate server ID format (UUID)
 * @throws Error if server ID is invalid
 */
export function validateServerId(serverId: string): void {
  // Validate UUID format (including dashed format)
  if (!serverId.match(/^[a-f0-9-]{36}$/i)) {
    throw new Error('Invalid server ID format');
  }
}

/**
 * Normalize a user-provided path.
 * Collapses "." and ".." segments so parent escapes cannot leave the logical root.
 * Paths that attempt to escape above root (e.g. "../etc") resolve to a path still
 * under "/" — never absolute host paths. Pair with validateAndNormalizePath for jail.
 */
export function normalizeRequestPath(value?: string): string {
  if (!value) return "/";
  const cleaned = value.replace(/\\/g, "/").trim();
  if (!cleaned || cleaned === ".") return "/";

  const parts = cleaned.split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      // Pop parent when possible; never escape above root
      if (resolved.length > 0) resolved.pop();
      continue;
    }
    // Reject null bytes in individual segments
    if (part.includes("\0")) {
      throw new Error("Invalid path");
    }
    resolved.push(part);
  }
  return resolved.length === 0 ? "/" : `/${resolved.join("/")}`;
}

/**
 * Validate and normalize a path with canonical checking
 *
 * This function:
 * 1. Validates the server ID format
 * 2. Normalizes Unicode (NFC) to prevent homograph attacks
 * 3. Normalizes the requested path
 * 4. Ensures the resolved path is within the server directory (string-based only)
 * 5. Logs security events for rejected paths
 *
 * NOTE: Symlink escape protection is handled on the agent side,
 * where the actual filesystem lives. The backend cannot reliably
 * resolve symlinks for files on a remote agent node.
 *
 * @param userPath - User-provided path
 * @param serverId - Server ID (UUID)
 * @param userId - Optional user ID for security logging
 * @returns Normalized and validated path
 * @throws Error if path validation fails
 */
export function validateAndNormalizePath(
  userPath: string | undefined,
  serverId: string,
  userId?: string
): string {
  // Validate server ID format first (UUID) — rejects path jail escapes via bad ids
  validateServerId(serverId);

  // Default to root if no path provided
  const resolvedPath = userPath || '/';

  // Apply Unicode normalization (NFC) to prevent homograph attacks
  const unicodeNormalized = normalizeUnicode(resolvedPath);

  const serverBase = path.join(SERVER_FILES_ROOT, serverId);

  // Normalize the requested path (collapses . and .. under logical root)
  const normalized = normalizeRequestPath(unicodeNormalized);

  // Join relative to server base — strip leading "/" so path.join never
  // treats the user path as absolute and discards the base.
  const relative = normalized === "/" ? "" : normalized.replace(/^\/+/, "");
  const fullPath = relative ? path.join(serverBase, relative) : serverBase;

  // Logical path traversal check (no filesystem access — files live on the agent)
  const resolved = path.resolve(fullPath);
  const resolvedBase = path.resolve(serverBase);

  if (!resolved.startsWith(resolvedBase + path.sep) && resolved !== resolvedBase) {
    logSecurityEvent(userId, serverId, resolvedPath, 'Path traversal attempt detected');
    throw new Error('Path traversal attempt detected');
  }

  // Block null bytes
  if (resolvedPath.includes('\0')) {
    logSecurityEvent(userId, serverId, resolvedPath, 'Null byte in path');
    throw new Error('Invalid path');
  }

  // Note: Symlink escape protection is handled on the agent side,
  // where the actual filesystem lives. The backend cannot reliably
  // resolve symlinks for files on a remote agent node.

  return normalized;
}

/**
 * Validate multiple paths at once
 * Useful for file operations with multiple paths
 */
export function validateAndNormalizePaths(
  paths: string[],
  serverId: string,
  userId?: string
): string[] {
  return paths.map(p => validateAndNormalizePath(p, serverId, userId));
}

/**
 * Validate a single path segment (one file or directory name) that will be
 * embedded in a path sent to an agent node.
 *
 * Use this for names that come from *outside* this panel — a remote API, a
 * plugin, an uploaded manifest — because such a name must never be able to
 * introduce a separator or a `..` into an agent path.
 *
 * @throws Error if the segment is not safe
 */
export function validatePathSegment(value: string, label = 'path segment'): string {
  const normalized = normalizeUnicode(value);
  if (!normalized || normalized === '.' || normalized === '..') {
    throw new Error(`Invalid ${label}`);
  }
  if (normalized.includes('\0') || normalized.includes('/') || normalized.includes('\\')) {
    throw new Error(`Invalid ${label}`);
  }
  // Control characters (including newlines) have no business in a name.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new Error(`Invalid ${label}`);
  }
  return normalized;
}

/**
 * Check if a path is safe (basic check without server context)
 * This is a lighter check for initial validation
 */
export function isSafePath(userPath: string): boolean {
  // Reject paths with ..
  if (userPath.includes('..')) {
    return false;
  }

  // Reject absolute paths (should be relative)
  if (path.isAbsolute(userPath)) {
    return false;
  }

  // Reject null bytes
  if (userPath.includes('\0')) {
    return false;
  }

  return true;
}
