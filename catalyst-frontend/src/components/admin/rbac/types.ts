/** Shared types for the isolated Panel / Nodes / Servers access editor. */

export type AccessGrantScope = 'panel' | 'node' | 'node_servers' | 'server';
/** Short alias for consumers that already use the backend's GrantScope name. */
export type GrantScope = AccessGrantScope;

export interface AccessGrant {
  scope: AccessGrantScope;
  /** Node target for node and node_servers; null means every node. */
  nodeId: string | null;
  /** Server target for server; null for every other scope. */
  serverId: string | null;
  permissions: string[];
  /** ISO date/time string, or null when the grant does not expire. */
  expiresAt: string | null;
}

/** Alias that reads naturally at call sites which call these records grants. */
export type Grant = AccessGrant;

export interface AccessNode {
  id: string;
  name: string;
  hostname?: string | null;
}

export interface AccessServer {
  id: string;
  name: string;
  /** Either nodeId or node.id can be supplied by the parent. */
  nodeId?: string | null;
  nodeName?: string | null;
  node?: {
    id?: string | null;
    name?: string | null;
    hostname?: string | null;
  } | null;
}

/**
 * Permission catalogs may be simple string arrays, `{ value, label }`
 * options, or grouped catalog entries with a nested `permissions` array.
 * The optional fields and index signature keep the presentational component
 * compatible with the existing admin catalog payload as well as plugin data.
 */
export interface AccessPermissionOption {
  value?: string;
  permission?: string;
  id?: string;
  key?: string;
  name?: string;
  label?: string;
  description?: string;
  group?: string;
  category?: string;
  permissions?: readonly AccessPermissionInput[];
  [key: string]: unknown;
}

export type AccessPermissionInput = string | AccessPermissionOption;
export type AccessPermissionCatalog =
  readonly AccessPermissionInput[] | Readonly<Record<string, unknown>>;

export interface AccessLevelDefinition {
  id: string;
  label?: string;
  permissions: readonly string[];
}

export interface AccessPanelLevelGroup {
  id: string;
  label?: string;
  levels: readonly AccessLevelDefinition[];
}

export interface AccessPanelToggle {
  id: string;
  permission: string;
  label?: string;
}

export interface AccessLevelCatalog {
  panelGroups?: readonly AccessPanelLevelGroup[];
  panelToggles?: readonly AccessPanelToggle[];
  nodeLevels?: readonly AccessLevelDefinition[];
  serverLevels?: readonly AccessLevelDefinition[];
}

export interface AccessGrantEditorProps {
  /** Controlled grants. The editor never mutates this array or its entries. */
  value?: readonly AccessGrant[];
  onChange: (grants: AccessGrant[]) => void;
  nodes?: readonly AccessNode[];
  servers?: readonly AccessServer[];
  panelPermissions?: AccessPermissionCatalog;
  nodePermissions?: AccessPermissionCatalog;
  serverPermissions?: AccessPermissionCatalog;
  /** Optional exact level metadata returned by GET /api/rbac/catalog. */
  levelCatalog?: AccessLevelCatalog;
  disabled?: boolean;
  className?: string;
}

export interface EffectiveAccessSource {
  label?: string;
  name?: string;
  title?: string;
  kind?: string;
  roleId?: string;
  roleName?: string;
  shareId?: string;
  grantedById?: string | null;
  migratedFrom?: readonly string[];
  detail?: string;
  [key: string]: unknown;
}

export type EffectiveAccessSourceInput = string | EffectiveAccessSource;

export interface EffectiveAccessRow {
  id?: string;
  /** Human-readable permission or target label. */
  label?: string;
  name?: string;
  permission?: string;
  target?: string | null;
  level?: string;
  description?: string;
  allowed: boolean;
  /** Strings are already human-readable; objects may provide label/name/etc. */
  sources?: readonly EffectiveAccessSourceInput[] | EffectiveAccessSourceInput;
}

export type EffectiveAccessRowCollection = EffectiveAccessRow | readonly EffectiveAccessRow[];

export interface EffectiveAccessRows {
  panel?: EffectiveAccessRowCollection;
  node?: EffectiveAccessRowCollection;
  server?: EffectiveAccessRowCollection;
  nodes?: EffectiveAccessRowCollection;
  servers?: EffectiveAccessRowCollection;
}

export interface EffectiveAccessCardProps extends EffectiveAccessRows {
  /** Explicit aliases are useful when the parent also has panel/node/server data props. */
  panelRows?: EffectiveAccessRowCollection;
  nodeRows?: EffectiveAccessRowCollection;
  serverRows?: EffectiveAccessRowCollection;
  rows?: EffectiveAccessRows;
  effective?: EffectiveAccessRows;
  className?: string;
  /** True while the effective-access query is still loading. */
  loading?: boolean;
  /** True when the effective-access query failed or returned no data. */
  unavailable?: boolean;
}
