export const GRANT_SCOPES = ['panel', 'node', 'node_servers', 'server'] as const;
export type GrantScope = (typeof GRANT_SCOPES)[number];

export interface GrantTarget {
  nodeId?: string | null;
  serverId?: string | null;
}

export interface GrantWriteInput extends GrantTarget {
  scope: GrantScope;
  permissions: readonly string[];
  expiresAt?: Date | null;
}

export type GrantInput = GrantWriteInput;

export interface NormalizedGrant {
  scope: GrantScope;
  nodeId: string | null;
  serverId: string | null;
  permissions: string[];
  expiresAt: Date | null;
}

export type GrantSourceKind = 'superuser' | 'owner' | 'role' | 'direct' | 'share' | 'legacy' | 'api-key' | 'node-assignment';

export interface GrantSource {
  kind: GrantSourceKind;
  roleId?: string;
  roleName?: string;
  shareId?: string;
  grantedById?: string | null;
  migratedFrom?: readonly string[];
  detail?: string;
}

export interface GrantRow extends NormalizedGrant {
  id: string;
  roleId: string;
  roleName?: string;
  source?: GrantSource;
}

export interface RoleRow {
  id: string;
  name: string;
  grants?: readonly GrantRow[];
  personalForUserId?: string | null;
  migratedFrom?: readonly string[];
  administratorLevel?: boolean;
}

export interface ShareRow {
  id: string;
  userId: string;
  serverId: string;
  serverOwnerId: string;
  permissions: readonly string[];
  grantedById?: string | null;
  systemOwnerGrant?: boolean;
}

export interface ServerTarget {
  id: string;
  nodeId: string;
  ownerId: string;
}

export interface ActiveGrant extends NormalizedGrant {
  source: GrantSource;
}

export interface Compiled {
  userId: string;
  /** Ownership is authority too; empty/error/banned principals must not retain it. */
  ownerImplicit: boolean;
  superuser: boolean;
  panel: Set<string>;
  nodeAll: Set<string>;
  node: Map<string, Set<string>>;
  serversAll: Set<string>;
  serversOnNode: Map<string, Set<string>>;
  server: Map<string, Set<string>>;
  activeGrants: ActiveGrant[];
  minExpiry: Date | null;
}

export interface CompileInput {
  userId: string;
  now: Date;
  banned?: boolean;
  lockedUntil?: Date | null;
  roles?: readonly RoleRow[];
  personalRole?: RoleRow | null;
  grants?: readonly GrantRow[];
  shares?: readonly ShareRow[];
}

export interface KeyCompileInput {
  id: string;
  now: Date;
  allPermissions: boolean;
  grants: readonly GrantRow[];
  expiresAt?: Date | null;
}

export interface Principal {
  user: Compiled;
  key: null | {
    allPermissions: boolean;
    compiled: Compiled;
  };
}
