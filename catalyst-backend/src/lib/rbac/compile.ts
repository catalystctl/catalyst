import type {
  ActiveGrant,
  CompileInput,
  Compiled,
  GrantRow,
  GrantSource,
  KeyCompileInput,
  NormalizedGrant,
  RoleRow,
} from './types.js';

export function createEmptyCompiled(userId: string): Compiled {
  return {
    userId,
    ownerImplicit: false,
    superuser: false,
    panel: new Set<string>(),
    nodeAll: new Set<string>(),
    node: new Map<string, Set<string>>(),
    serversAll: new Set<string>(),
    serversOnNode: new Map<string, Set<string>>(),
    server: new Map<string, Set<string>>(),
    activeGrants: [],
    minExpiry: null,
  };
}

function addToMap(map: Map<string, Set<string>>, key: string, permissions: readonly string[]): void {
  const target = map.get(key) ?? new Set<string>();
  for (const permission of permissions) target.add(permission);
  map.set(key, target);
}

function includeExpiry(compiled: Compiled, expiresAt: Date | null): void {
  if (expiresAt === null) return;
  if (compiled.minExpiry === null || expiresAt.getTime() < compiled.minExpiry.getTime()) {
    compiled.minExpiry = expiresAt;
  }
}

function validTarget(grant: NormalizedGrant): boolean {
  switch (grant.scope) {
    case 'panel':
      return grant.nodeId === null && grant.serverId === null;
    case 'node':
    case 'node_servers':
      return grant.serverId === null;
    case 'server':
      return grant.nodeId === null && grant.serverId !== null;
  }
}

function roleSource(role: RoleRow | undefined, grant: GrantRow, userId: string): GrantSource {
  if (grant.source !== undefined) return grant.source;
  if (role?.personalForUserId === userId) {
    return {
      kind: 'direct',
      roleId: role.id,
      roleName: role.name,
      migratedFrom: role.migratedFrom ?? [],
    };
  }
  return {
    kind: role === undefined ? 'legacy' : 'role',
    roleId: grant.roleId,
    roleName: grant.roleName ?? role?.name,
    migratedFrom: role?.migratedFrom ?? [],
  };
}

function addGrant(compiled: Compiled, grant: GrantRow, source: GrantSource, now: Date): void {
  if (!validTarget(grant) || grant.permissions.length === 0) return;
  if (grant.expiresAt !== null) {
    const expiry = grant.expiresAt.getTime();
    if (Number.isNaN(expiry) || expiry <= now.getTime()) return;
  }

  const permissions = [...new Set(grant.permissions)];
  const active: ActiveGrant = {
    scope: grant.scope,
    nodeId: grant.nodeId,
    serverId: grant.serverId,
    permissions,
    expiresAt: grant.expiresAt,
    source,
  };
  compiled.activeGrants.push(active);
  includeExpiry(compiled, grant.expiresAt);

  switch (grant.scope) {
    case 'panel':
      for (const permission of permissions) compiled.panel.add(permission);
      if (permissions.includes('*')) compiled.superuser = true;
      break;
    case 'node':
      if (grant.nodeId === null) {
        for (const permission of permissions) compiled.nodeAll.add(permission);
      } else {
        addToMap(compiled.node, grant.nodeId, permissions);
      }
      break;
    case 'node_servers':
      if (grant.nodeId === null) {
        for (const permission of permissions) compiled.serversAll.add(permission);
      } else {
        addToMap(compiled.serversOnNode, grant.nodeId, permissions);
      }
      break;
    case 'server':
      if (grant.serverId !== null) addToMap(compiled.server, grant.serverId, permissions);
      break;
  }
}

/** Compile active role, Direct access, and explicit share grants. Pure. */
export function compilePrincipal(input: CompileInput): Compiled {
  const compiled = createEmptyCompiled(input.userId);
  const locked = input.lockedUntil !== null && input.lockedUntil !== undefined &&
    (Number.isNaN(input.lockedUntil.getTime()) || input.lockedUntil.getTime() > input.now.getTime());
  if (input.banned === true || locked) return compiled;
  compiled.ownerImplicit = true;

  const foreignPersonalRoleIds = new Set(
    (input.roles ?? [])
      .filter((role) => role.personalForUserId !== null && role.personalForUserId !== undefined && role.personalForUserId !== input.userId)
      .map((role) => role.id),
  );
  if (input.personalRole?.personalForUserId !== null &&
    input.personalRole?.personalForUserId !== undefined &&
    input.personalRole.personalForUserId !== input.userId) {
    foreignPersonalRoleIds.add(input.personalRole.id);
  }
  const roles = (input.roles ?? []).filter((role) => !foreignPersonalRoleIds.has(role.id));
  if (input.personalRole !== null && input.personalRole !== undefined &&
    !foreignPersonalRoleIds.has(input.personalRole.id) &&
    !roles.some((role) => role.id === input.personalRole?.id)) {
    roles.push(input.personalRole);
  }
  const roleById = new Map(roles.map((role) => [role.id, role]));
  const grants = (input.grants ?? []).filter((grant) => !foreignPersonalRoleIds.has(grant.roleId));
  for (const role of roles) grants.push(...(role.grants ?? []));

  const seen = new Set<string>();
  for (const grant of grants) {
    if (seen.has(grant.id)) continue;
    seen.add(grant.id);
    addGrant(compiled, grant, roleSource(roleById.get(grant.roleId), grant, input.userId), input.now);
  }

  for (const share of input.shares ?? []) {
    if (share.userId !== input.userId) continue;
    // Ownership is evaluated from Server.ownerId, never from a redundant row,
    // so current-owner rows never compile as shares. A row flagged
    // systemOwnerGrant for a NON-owner is different: the migration keeps and
    // reports it (no evidence to remove), so it must still compile as a share.
    if (share.userId === share.serverOwnerId) continue;
    const grant: GrantRow = {
      id: share.id,
      roleId: `share:${share.id}`,
      scope: 'server',
      nodeId: null,
      serverId: share.serverId,
      permissions: [...new Set(share.permissions)],
      expiresAt: null,
    };
    addGrant(compiled, grant, {
      kind: 'share',
      shareId: share.id,
      grantedById: share.grantedById ?? null,
    }, input.now);
  }

  return compiled;
}

/**
 * Compile a standalone grant list (no roles, shares or owner implicit) into a
 * Compiled view. Used to project a role's grants through the legacy flatten
 * helpers (flattenCompiledForLegacy) without resolving a principal.
 */
export function compileGrantList(grants: readonly NormalizedGrant[], now = new Date()): Compiled {
  const compiled = createEmptyCompiled('grant-list');
  grants.forEach((grant, index) => {
    addGrant(
      compiled,
      {
        id: `grant-list:${index}`,
        roleId: 'grant-list',
        scope: grant.scope,
        nodeId: grant.nodeId,
        serverId: grant.serverId,
        permissions: [...grant.permissions],
        expiresAt: grant.expiresAt,
      },
      { kind: 'legacy', roleId: 'grant-list' },
      now,
    );
  });
  return compiled;
}

/** Compile a key's own ceiling. Ownership is deliberately not inherited. */
export function compileKey(input: KeyCompileInput): Compiled {
  const userId = `apikey:${input.id}`;
  if (input.expiresAt !== null && input.expiresAt !== undefined &&
    (Number.isNaN(input.expiresAt.getTime()) || input.expiresAt.getTime() <= input.now.getTime())) {
    return createEmptyCompiled(userId);
  }
  const role: RoleRow = { id: userId, name: 'API key' };
  const grants = input.grants.map((grant) => ({
    ...grant,
    roleId: userId,
    source: grant.source ?? { kind: 'api-key' as const },
  }));
  const compiled = compilePrincipal({
    userId,
    now: input.now,
    roles: [{ ...role, grants }],
  });
  if (input.expiresAt !== null && input.expiresAt !== undefined) includeExpiry(compiled, input.expiresAt);
  return compiled;
}
