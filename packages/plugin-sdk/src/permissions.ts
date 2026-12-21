/**
 * Typed permission declarations for plugin manifests.
 *
 * Declaring capabilities through this helper keeps a plugin's requested
 * scopes and their reviewer-facing descriptions in one place and produces a
 * manifest fragment that spreads directly into `plugin.json` at build time
 * (or serves as the source of truth for codegen).
 */

/** One declared capability with optional reviewer-facing copy. */
export interface PermissionDefinition {
  /** Raw permission token, e.g. "server.read" or a custom "tickets.read". */
  token: string;
  /**
   * Short reviewer-facing sentence describing what granting this token lets
   * the plugin do. Built-in panel scopes already ship copy — supply this for
   * custom scopes (or to refine wording). Max 200 chars; validated keys must
   * be declared permissions.
   */
  description?: string;
}

export interface PermissionsManifestFragment {
  /** Token list for manifest `permissions`. */
  permissions: string[];
  /** Description map for manifest `permissionDescriptions`. */
  permissionDescriptions?: Record<string, string>;
}

/**
 * One permission a plugin exposes to the panel's role editor.
 *
 * These are NOT plugin capabilities: `definePermissions` tokens are granted to
 * the plugin by an admin, while these are granted to panel users through a
 * role. The plugin's frontend gates its own tabs, pages and slot components on
 * the same ids via `requiredPermissions`.
 */
export interface UserPermissionDefinition {
  /** Token the plugin checks, e.g. "tickets.view". Max 64 chars. */
  id: string;
  /** Role-editor label, e.g. "View the ticket queue". Max 64 chars. */
  label: string;
  /** Optional role-editor sentence, max 200 chars. */
  description?: string;
  /** Grant family used by the panel role editor. Defaults to `panel`. */
  scope?: 'panel' | 'server';
}

export interface UserPermissionsManifestFragment {
  /** Entry list for manifest `userPermissions`. */
  userPermissions: UserPermissionDefinition[];
}

/**
 * Panel manifest validation limits for `userPermissions`. Kept in step with
 * `catalyst-backend/src/plugins/validator.ts`; the SDK helper rejects values
 * the panel would refuse at discovery so authors see the error at build time.
 */
export const USER_PERMISSION_ID_REGEX = /^[a-zA-Z0-9_.-]{1,64}$/;
export const USER_PERMISSION_LABEL_MAX = 64;
export const USER_PERMISSION_DESCRIPTION_MAX = 200;
export const MAX_USER_PERMISSIONS = 32;

/**
 * Expose permissions panel roles can be granted.
 *
 * ```ts
 * export const exposedPermissions = defineUserPermissions(
 *   { id: 'tickets.view', label: 'View the ticket queue' },
 *   { id: 'tickets.reply', label: 'Reply to tickets', description: 'Also sends the reply email.' },
 * );
 * // → { userPermissions: [{ id: 'tickets.view', label: 'View the ticket queue' }, ...] }
 * ```
 *
 * The panel lists these under **Plugins** in the role editor. Ids that are
 * also built-in permissions are ignored there — use the built-in directly.
 *
 * Throws with an actionable message when an entry would be rejected by the
 * panel manifest validator (bad id shape, wildcard, over-long label or
 * description, duplicate id, more than 32 entries).
 */
export function defineUserPermissions(
  ...defs: UserPermissionDefinition[]
): UserPermissionsManifestFragment {
  if (defs.length > MAX_USER_PERMISSIONS) {
    throw new Error(
      `defineUserPermissions: a plugin may declare at most ${MAX_USER_PERMISSIONS} user permissions (got ${defs.length})`,
    );
  }
  const userPermissions: UserPermissionDefinition[] = [];
  const seen = new Set<string>();

  for (const def of defs) {
    if (!def?.id) {
      throw new Error('defineUserPermissions: every permission needs an "id"');
    }
    if (!USER_PERMISSION_ID_REGEX.test(def.id)) {
      throw new Error(
        `defineUserPermissions: invalid permission id "${def.id}" — use 1-64 characters of letters, digits, "_", "." or "-"`,
      );
    }
    if (seen.has(def.id)) {
      throw new Error(`defineUserPermissions: duplicate permission id "${def.id}"`);
    }
    if (typeof def.label !== 'string' || def.label.length < 1 || def.label.length > USER_PERMISSION_LABEL_MAX) {
      throw new Error(
        `defineUserPermissions: permission "${def.id}" needs a label of 1-${USER_PERMISSION_LABEL_MAX} characters`,
      );
    }
    if (
      def.description !== undefined &&
      (typeof def.description !== 'string' ||
        def.description.length < 1 ||
        def.description.length > USER_PERMISSION_DESCRIPTION_MAX)
    ) {
      throw new Error(
        `defineUserPermissions: permission "${def.id}" description must be 1-${USER_PERMISSION_DESCRIPTION_MAX} characters`,
      );
    }
    if (def.scope !== undefined && def.scope !== 'panel' && def.scope !== 'server') {
      throw new Error(`defineUserPermissions: permission "${def.id}" scope must be "panel" or "server"`);
    }
    seen.add(def.id);
    userPermissions.push({
      id: def.id,
      label: def.label,
      ...(def.description ? { description: def.description } : {}),
      ...(def.scope ? { scope: def.scope } : {}),
    });
  }

  return { userPermissions };
}

/**
 * Declare a plugin's capabilities.
 *
 * ```ts
 * export const manifestPermissions = definePermissions(
 *   { token: 'server.read' },
 *   { token: 'tickets.read', description: 'Read all support tickets' },
 * );
 * // → { permissions: ['server.read', 'tickets.read'],
 * //     permissionDescriptions: { 'tickets.read': 'Read all support tickets' } }
 * ```
 */
export function definePermissions(...defs: Array<string | PermissionDefinition>): PermissionsManifestFragment {
  const permissions: string[] = [];
  const permissionDescriptions: Record<string, string> = {};

  for (const def of defs) {
    const entry: PermissionDefinition =
      typeof def === 'string' ? { token: def } : def;
    if (!entry.token || permissions.includes(entry.token)) continue;
    permissions.push(entry.token);
    if (entry.description) {
      permissionDescriptions[entry.token] = entry.description.slice(0, 200);
    }
  }

  return {
    permissions,
    ...(Object.keys(permissionDescriptions).length > 0 ? { permissionDescriptions } : {}),
  };
}
