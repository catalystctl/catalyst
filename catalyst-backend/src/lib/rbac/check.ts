import type {
  Compiled,
  GrantSource,
  NormalizedGrant,
  Principal,
  ServerTarget,
} from './types.js';
import {
  OWNER_IMPLICIT_PERMISSIONS,
  SERVER_PERMISSIONS,
} from './vocabulary.js';

export function panelAllows(compiled: Compiled, permission: string): boolean {
  return compiled.superuser || compiled.panel.has(permission);
}

/** nodeId null means an all-node grant is required; a specific id also accepts nodeAll. */
export function nodeAllows(compiled: Compiled, permission: string, nodeId: string | null): boolean {
  if (compiled.superuser || compiled.nodeAll.has(permission)) return true;
  return nodeId !== null && (compiled.node.get(nodeId)?.has(permission) ?? false);
}

/** nodeId null means an all-server grant is required; a specific node also accepts serversAll. */
export function nodeServersAllows(compiled: Compiled, permission: string, nodeId: string | null): boolean {
  if (compiled.superuser || compiled.serversAll.has(permission)) return true;
  return nodeId !== null && (compiled.serversOnNode.get(nodeId)?.has(permission) ?? false);
}

export function serverAllows(compiled: Compiled, permission: string, target: ServerTarget): boolean {
  if (compiled.superuser) return true;
  if (compiled.ownerImplicit && compiled.userId === target.ownerId && OWNER_IMPLICIT_PERMISSIONS.includes(permission)) return true;
  return nodeServersAllows(compiled, permission, target.nodeId) ||
    (compiled.server.get(target.id)?.has(permission) ?? false);
}

function withKey(principal: Principal, userAnswer: boolean, keyAnswer: boolean): boolean {
  if (!userAnswer) return false;
  return principal.key === null || principal.key.allPermissions || keyAnswer;
}

export function canPanel(principal: Principal, permission: string): boolean {
  return withKey(
    principal,
    panelAllows(principal.user, permission),
    principal.key?.compiled ? panelAllows(principal.key.compiled, permission) : false,
  );
}

export function canNodeOnTarget(principal: Principal, permission: string, nodeId: string | null): boolean {
  return withKey(
    principal,
    nodeAllows(principal.user, permission, nodeId),
    principal.key?.compiled ? nodeAllows(principal.key.compiled, permission, nodeId) : false,
  );
}

export function canNode(principal: Principal, permission: string, nodeId: string): boolean {
  return canNodeOnTarget(principal, permission, nodeId);
}

/** True when the principal holds any node-family grant on this node. */
export function hasAnyNodeGrant(principal: Principal, nodeId: string): boolean {
  const answer = (compiled: Compiled): boolean =>
    compiled.superuser || compiled.nodeAll.size > 0 || (compiled.node.get(nodeId)?.size ?? 0) > 0;
  return withKey(
    principal,
    answer(principal.user),
    principal.key?.compiled ? answer(principal.key.compiled) : false,
  );
}

export function canNodeServersOnTarget(
  principal: Principal,
  permission: string,
  nodeId: string | null,
): boolean {
  return withKey(
    principal,
    nodeServersAllows(principal.user, permission, nodeId),
    principal.key?.compiled ? nodeServersAllows(principal.key.compiled, permission, nodeId) : false,
  );
}

export function canServer(principal: Principal, permission: string, target: ServerTarget): boolean {
  return withKey(
    principal,
    serverAllows(principal.user, permission, target),
    principal.key?.compiled ? serverAllows(principal.key.compiled, permission, target) : false,
  );
}

function compiledMayHaveServerPermission(
  compiled: Compiled,
  permission: string,
  includeOwnership: boolean,
): boolean {
  if (compiled.superuser || compiled.serversAll.has(permission)) return true;
  if (includeOwnership && compiled.ownerImplicit && OWNER_IMPLICIT_PERMISSIONS.includes(permission)) return true;
  for (const permissions of compiled.serversOnNode.values()) {
    if (permissions.has(permission)) return true;
  }
  for (const permissions of compiled.server.values()) {
    if (permissions.has(permission)) return true;
  }
  return false;
}

/**
 * Conservative pre-lookup gate for bulk routes. It only rejects principals
 * that cannot hold the permission on any target; the concrete canServer check
 * remains authoritative after targets are loaded. Ownership is potential on
 * the user side, never on an API-key ceiling.
 */
export function mayHaveServerPermission(
  principal: Principal,
  permission: string,
  includeOwnership = true,
): boolean {
  if (!compiledMayHaveServerPermission(principal.user, permission, includeOwnership)) return false;
  return principal.key === null || principal.key.allPermissions ||
    compiledMayHaveServerPermission(principal.key.compiled, permission, false);
}

export function effectiveServerPermissionsUser(compiled: Compiled, target: ServerTarget): Set<string> {
  const result = new Set<string>(compiled.superuser ? SERVER_PERMISSIONS : []);
  if (compiled.ownerImplicit && compiled.userId === target.ownerId) {
    for (const permission of OWNER_IMPLICIT_PERMISSIONS) result.add(permission);
  }
  for (const permission of compiled.serversAll) result.add(permission);
  for (const permission of compiled.serversOnNode.get(target.nodeId) ?? []) result.add(permission);
  for (const permission of compiled.server.get(target.id) ?? []) result.add(permission);
  return result;
}

export function effectiveServerPermissions(principal: Principal, target: ServerTarget): Set<string> {
  const user = effectiveServerPermissionsUser(principal.user, target);
  if (principal.key === null || principal.key.allPermissions) return user;
  const key = effectiveServerPermissionsUser(principal.key.compiled, target);
  return new Set([...user].filter((permission) => key.has(permission)));
}

function serverVisibleUser(compiled: Compiled, target: ServerTarget): boolean {
  if (compiled.superuser || (compiled.ownerImplicit && compiled.userId === target.ownerId)) return true;
  return compiled.serversAll.size > 0 ||
    (compiled.serversOnNode.get(target.nodeId)?.size ?? 0) > 0 ||
    (compiled.server.get(target.id)?.size ?? 0) > 0 ||
    compiled.nodeAll.size > 0 ||
    (compiled.node.get(target.nodeId)?.size ?? 0) > 0;
}

export function isServerVisible(principal: Principal, target: ServerTarget): boolean {
  return withKey(
    principal,
    serverVisibleUser(principal.user, target),
    principal.key?.compiled ? serverVisibleUser(principal.key.compiled, target) : false,
  );
}

export function filterVisibleServers<T extends ServerTarget>(principal: Principal, servers: readonly T[]): T[] {
  return servers.filter((server) => isServerVisible(principal, server));
}

function anyNodeGrantUser(compiled: Compiled, nodeId: string): boolean {
  return compiled.superuser || compiled.nodeAll.size > 0 || (compiled.node.get(nodeId)?.size ?? 0) > 0;
}

function anyNodeServersGrantUser(compiled: Compiled, nodeId: string): boolean {
  return compiled.superuser || compiled.serversAll.size > 0 ||
    (compiled.serversOnNode.get(nodeId)?.size ?? 0) > 0;
}

/** Nodes are name-visible through node, node_servers, or a visible server. */
export function visibleNodeIds<T extends ServerTarget>(
  principal: Principal,
  nodes: readonly { id: string }[],
  servers: readonly T[],
): Set<string> {
  const visibleServers = filterVisibleServers(principal, servers);
  const result = new Set<string>();
  for (const node of nodes) {
    const nodeGrant = withKey(
      principal,
      anyNodeGrantUser(principal.user, node.id) || anyNodeServersGrantUser(principal.user, node.id),
      principal.key?.compiled
        ? anyNodeGrantUser(principal.key.compiled, node.id) || anyNodeServersGrantUser(principal.key.compiled, node.id)
        : false,
    );
    if (nodeGrant || visibleServers.some((server) => server.nodeId === node.id)) result.add(node.id);
  }
  return result;
}

export function canCreateServerOn(principal: Principal, nodeId: string): boolean {
  return canPanel(principal, 'server.create') || canNode(principal, 'node.create_servers', nodeId);
}

export function requireServer(
  principal: Principal,
  target: ServerTarget,
  permissions: readonly string[],
  mode: 'all' | 'any' = 'all',
): boolean {
  return mode === 'all'
    ? permissions.every((permission) => canServer(principal, permission, target))
    : permissions.some((permission) => canServer(principal, permission, target));
}

export function canUseSftp(principal: Principal, target: ServerTarget): boolean {
  return canServer(principal, 'file.read', target) || canServer(principal, 'file.write', target);
}

export type ServerActionFailure = 'not_found' | 'forbidden' | 'suspended';

export interface ServerActionTarget extends ServerTarget {
  suspendedAt?: Date | null;
  suspensionReason?: string | null;
}

export interface ServerActionOptions {
  mode?: 'all' | 'any';
  allowSuspended?: boolean;
  suspensionEnforced?: boolean;
}

/**
 * Canonical server-action ordering. A missing or invisible target is always
 * indistinguishable; only a visible target can produce a permission or
 * suspension error. Transport adapters map these reasons to their own error
 * shapes, while this function remains DB- and Fastify-free.
 */
export function evaluateServerAction(
  principal: Principal,
  server: ServerActionTarget | null,
  permissions: readonly string[],
  options: ServerActionOptions = {},
): ServerActionFailure | null {
  if (server === null || !isServerVisible(principal, server)) return 'not_found';
  const allowed = (options.mode ?? 'all') === 'any'
    ? permissions.some((permission) => canServer(principal, permission, server))
    : permissions.every((permission) => canServer(principal, permission, server));
  if (!allowed) return 'forbidden';
  if (
    options.suspensionEnforced !== false &&
    options.allowSuspended !== true &&
    server.suspendedAt
  ) {
    return 'suspended';
  }
  return null;
}

export interface CoverageContext {
  getServerTarget: (serverId: string) => ServerTarget | undefined;
}

/** Target-aware coverage used for grant diffs, shares, and API-key minting. */
export function coversGrant(
  editor: Principal,
  grant: NormalizedGrant,
  context: CoverageContext,
): boolean {
  if (grant.permissions.length === 0) return true;
  switch (grant.scope) {
    case 'panel':
      return grant.permissions.every((permission) => canPanel(editor, permission));
    case 'node':
      return grant.permissions.every((permission) => canNodeOnTarget(editor, permission, grant.nodeId));
    case 'node_servers':
      return grant.permissions.every((permission) => canNodeServersOnTarget(editor, permission, grant.nodeId));
    case 'server': {
      if (grant.serverId === null) return false;
      const target = context.getServerTarget(grant.serverId);
      return target !== undefined && grant.permissions.every((permission) => canServer(editor, permission, target));
    }
  }
}

function sourceKey(source: GrantSource): string {
  return [
    source.kind,
    source.roleId ?? '',
    source.shareId ?? '',
    source.grantedById ?? '',
    source.detail ?? '',
  ].join('|');
}

function uniqueSources(sources: GrantSource[]): GrantSource[] {
  const seen = new Set<string>();
  return sources.filter((source) => {
    const key = sourceKey(source);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function superuserSource(compiled: Compiled): GrantSource[] {
  if (!compiled.superuser) return [];
  const grant = compiled.activeGrants.find((entry) => entry.scope === 'panel' && entry.permissions.includes('*'));
  return [{ ...grant?.source, kind: 'superuser' }];
}

export function panelAccessSources(compiled: Compiled, permission: string): GrantSource[] {
  return uniqueSources([
    ...superuserSource(compiled),
    ...compiled.activeGrants
      .filter((grant) => grant.scope === 'panel' && grant.permissions.includes(permission))
      .map((grant) => grant.source),
  ]);
}

export function nodeAccessSources(compiled: Compiled, permission: string, nodeId: string): GrantSource[] {
  return uniqueSources([
    ...superuserSource(compiled),
    ...compiled.activeGrants
      .filter((grant) => grant.scope === 'node' &&
        (grant.nodeId === null || grant.nodeId === nodeId) &&
        grant.permissions.includes(permission))
      .map((grant) => grant.source),
  ]);
}

export function serverAccessSources(compiled: Compiled, permission: string, target: ServerTarget): GrantSource[] {
  const sources = compiled.activeGrants
    .filter((grant) => {
      if (!grant.permissions.includes(permission)) return false;
      if (grant.scope === 'server') return grant.serverId === target.id;
      if (grant.scope === 'node_servers') return grant.nodeId === null || grant.nodeId === target.nodeId;
      return false;
    })
    .map((grant) => grant.source);
  if (compiled.ownerImplicit && compiled.userId === target.ownerId && OWNER_IMPLICIT_PERMISSIONS.includes(permission)) {
    sources.push({ kind: 'owner' });
  }
  return uniqueSources([...superuserSource(compiled), ...sources]);
}
