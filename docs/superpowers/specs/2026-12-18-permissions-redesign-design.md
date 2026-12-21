# Permission system redesign: Panel / Nodes / Servers

Status: v4 (consolidated after six independent reviews) · Date: 2026-12-18
This document has no override sections; every rule appears once.

## 1. Intent

Admins can't tell what a role does:
- A role picks exactly one boundary (`panel | all | nodes | servers`,
  `RoleScopePicker.tsx:9`, `routes/roles.ts:151`), so "read-only panel +
  servers A and B + node N" is impossible.
- Server permissions on a role silently apply to every server
  (`lib/server-access.ts:65`).
- Node permissions only act when some role of the user is also assigned to the
  node (`routes/nodes/shared.ts:81`), which no single screen shows.

Goal: each role has three independent sections, **Panel**, **Nodes**,
**Servers**. Everything a person can do is visible on their roles plus their
"Direct access", and summarised on their user page.

### Goals
- Three scopes that never leak into each other.
- Node access in two independent parts: the node itself; the servers on it.
- Specific servers grantable without any node rights.
- One resolver for every user-facing check (HTTP, SSE, WebSocket, SFTP, tasks,
  API keys, MCP, plugins).
- "Effective access" per user, with the source of each right.
- Migration proven by a dry-run diff; every behaviour change is in §8.

### Non-goals
- Deny rules. Grants are a pure union.
- Plugin capability grants (`Plugin.grantedPermissions`, `plugins/capabilities.ts`).
- Machine principals (node agent and deployment-token auth, `lib/agent-auth.ts`,
  `routes/file-tunnel.ts`). Only the user checks that mint them move.

### Anti-goals
- Any access change not listed in §8.
- Raw permission strings as the primary UI.
- A hand-rolled or target-less check path surviving (CI guards, §10).
- Access that depends on a combination of roles no screen shows.

## 2. Current state

### 2.1 Grant sources and their fate

| Source | Meaning today | Fate |
|---|---|---|
| `Role.permissions[]` | Panel rights; server rights on all servers; node rights acting only on assigned nodes; plugin tokens; `*`, `admin.read`, `admin.write` | Split by family into `RoleGrant` (§7); column kept read-only until removal release |
| `ServerRole` | Role↔server link, no perms; copied on clone (`server-clone-persist.ts:209`) | Unused; dropped in removal release |
| `RoleServerGrant` | Role perms on one server | → `server` grant |
| `RoleNodeGrant` | Role server perms on a node's servers (`null` = all) | → `node_servers` grant |
| `NodeAssignment` (user or role; optional expiry; `nodeId null` = all) | Node visible and its servers listed; with `node.server_manage`/`node.update` in **any** role → every operation on its servers | §7.1 step 8 |
| `ServerAccess` | Sub-user share | Kept; values normalised in place; new `grantedById` |
| `ServerAccessInvite` | Pending share | Kept; values normalised in place |
| `SftpPermanentToken` | Long-lived SFTP credential, revalidated on heartbeat | Kept; revalidation via resolver |
| `apikey.permissions[]` / `allPermissions` | Key ceiling | → `apikey.grants` (§6.4) |
| `perm:resourceId` strings | Scoped flat perms | → scoped grants |
| `LEGACY_ALIASES` | Split values | §3.2 fate table |

`lib/permission-vocabulary.ts` and the alias-wave plan in
`audit/permission-audit/TARGET-VOCABULARY.md` are **superseded** by §3; that
file is marked so in the same change.

### 2.2 Check paths (all move to `lib/rbac/`; old helpers deleted)

- **Libraries:** `lib/server-access-guard.ts`; `lib/server-access.ts`;
  `lib/server-access-batch.ts`; `lib/permissions.ts` (`hasPermission`,
  `hasAnyPermission`, `hasAllPermissions`, `permissionMatches`,
  `hasResourcePermission`, `isAdminUser`, `hasNodeAccess`,
  `getUserAccessibleNodes`, assignment helpers); `lib/permissions-catalog.ts`
  (`resolveServerPermissions`, `resolveUserPermissions*`);
  `lib/session-user.ts`; `lib/auth-session-cache.ts`.
- **Middleware and auth:** `middleware/authenticate.ts`
  (`enforceRouteKeyScope`, key intersection); `auth.ts:404-437` (better-auth
  admin hook) and `auth.ts:966-1010` (`syncUserAdminRoleColumn`);
  `routes/auth.ts` (`loadUserPermissions` :82, login :205, register :338,
  `/me` :381, `meCache` :38, self-delete last-admin :876);
  `routes/setup.ts` (name checks :341,347,377,457,648,792; admin-exists :493).
- **Server routes:** `routes/servers/_helpers.ts` (`ensureServerAccess`,
  `ensureServerAccessAll`, `canManageSubusers`, `canAccessServer`,
  `getEffectiveServerPermissions`, `checkPerm`, `checkIsAdmin`,
  `enforceKeyScope`); `servers/{crud.ts:130-270,385-413,455-565,1287-1320,
  variables.ts, network.ts, clone.ts:269,376,689,713-727, admin-ops.ts:37,471,
  create.ts:67, invites.ts, power-control.ts, power-shared.ts, stats.ts,
  install.ts, files.ts, databases.ts, core-shared.ts, mod-plugins-*.ts,
  modpacks.ts, cs2.ts}`; `routes/bulk-servers.ts`; `routes/backups.ts`;
  `routes/alerts.ts`; `routes/tasks.ts`; `routes/sftp.ts`;
  `routes/server-inline.ts:376-486`; `routes/metrics.ts`;
  `routes/metrics-stream.ts`; `routes/console-stream.ts`;
  `routes/sse-events.ts`; `routes/admin-events.ts`; `routes/dashboard.ts`.
- **Node routes:** `routes/nodes/{shared,core,agent,allocations,assignments,import}.ts`
  (incl. `core.ts:32` auto-update, `:432` deployment token, `:596` node API key).
- **Admin and panel routes:** `routes/admin/{users,servers,logs,shared,
  settings-core,settings-infra,settings-misc}.ts`; `routes/env.ts`;
  `routes/update.ts`; `routes/migration.ts`; `routes/nests.ts`;
  `routes/locations.ts`; `routes/templates.ts:96`; `routes/api-keys.ts`;
  `routes/roles.ts` (all endpoints, incl. :520,614,719,849,938,1029,1134);
  `routes/roles-shared.ts` (guards, last-admin, `freshEditorPermissions`,
  scope writer).
- **Realtime:** `websocket/gateway-client.ts`, `gateway-api.ts`,
  `gateway-connection.ts`, `gateway-routing.ts`.
- **Services:** `services/sftp-token-manager.ts`; `services/api-key-service.ts`;
  `services/server-clone-*`; `services/migration/*` (importer).
- **Plugins:** `plugins/route-table.ts`; `plugins/context.ts`
  (`hasPermission`, `requirePermission`); `routes/plugins.ts`; `routes/mcp.ts`
  and the MCP catalog.
- **Frontend gating:** `components/layout/navSections.ts`, `Sidebar.tsx`.

### 2.3 Divergent old semantics
Today's paths disagree (row-exists shares in `server-access-guard.ts:47`,
`crud.ts:385`, `clone.ts:713`, SSE/WS subscribe and allowlist; `crud.ts:1300`
accepts only `node.update`; `tasks.ts:121` ignores aliases). The dry run
(§7.2) models **each route's actual old path**, so every divergence is
reported per route; all intended ones are in §8.

### 2.4 Live bugs fixed first (rollout step 0, separate change)
1. A share with any permission can clone the server (`clone.ts:269,376,689`)
   and be a clone target (`clone.ts:713-727`).
2. A share with any permission reads full server detail (`crud.ts:385-413`).
3. Admin stream re-checks fail open on DB errors
   (`gateway-routing.ts:1426,1473` and `isAccountActive` :1381).

## 3. Vocabulary

### 3.1 Families
Every permission belongs to exactly one family, declared in a new
`lib/rbac/vocabulary.ts`; a test fails if a catalog permission has none.

- **Superuser** `*`: universal, also in key ceilings. Stored only as panel
  `['*']`. Granted only by superusers.
- **Panel**: `user.read|create|update|delete|ban|unban|set_roles`;
  `role.read|create|update|delete`; `template.read|create|update|delete`;
  `location.read|create|update|delete`; `apikey.read|write`;
  `apikey.read_all` (see all users' keys); `node.create`; `server.create`;
  `node.grant_access` (edit node grants only, §5.4); `diagnostics.download`;
  `migration.manage`; `update.trigger`; `settings.read|write` (settings, env,
  audit and system logs, system errors, admin events, global and node alert
  rules, panel plugins, update status); plugin tokens declared
  `scope: 'panel'` (the default).
- **Node**: `node.read`, `node.view_stats`, `node.update`, `node.delete`,
  `node.agent_control`, `node.manage_allocation`, `node.create_servers`.
- **Server**: `ALL_SERVER_PERMISSIONS` (includes `alert.*`, `backup.*`,
  `database.*`, `file.*`, `console.*`, `mods.manage`, `plugins.manage`,
  `server.archive`, every `server.*` except `server.create`) **plus**
  `server.suspend` and new `server.share` (manage sub-users, invites and
  other users' SFTP tokens); plugin tokens declared `scope: 'server'`.

### 3.2 Fate of legacy values (applied to every store)

| Stored value | Becomes | Still live? |
|---|---|---|
| `server.stop` | + `server.kill` | yes |
| `server.update` | + `server.startup|resources|network|storage` | yes |
| `server.suspend` | + `server.archive` | yes |
| `server.transfer` | + `server.migrate` | yes |
| `server.create` | panel `server.create` + `server.clone` on all servers | yes |
| `node.update` | + `node.agent_control` | yes |
| `node.server_manage` | `node_servers` grant (§7.1) | no |
| `node.assign` | `node.grant_access` | no |
| `apikey.manage` | `apikey.read` + `apikey.write` | no |
| `admin.read` / `admin.write` | expansion (§7.1 step 3) | no |

After migration the checker matches exactly; `LEGACY_ALIASES` is deleted.
`lib/rbac/normalize.ts` is the single write-time normaliser: every writer of
grants, shares, invites and keys goes through it and it rejects retired values
(`ROLE_GRANT_RETIRED_PERMISSION`). Writers: role APIs, direct access, shares,
invites, `admin/users.ts` server access editor, clone, `server-lifecycle.ts`
presets and `OWNER_SERVER_PERMISSIONS`, seed, setup, the Pterodactyl importer,
API-key service, legacy adapters. CI test: every preset ⊆ catalog.

### 3.3 Levels (what the UI writes)

Panel rows (**Off / View / Edit**):
- Users & roles: View = `user.read`, `role.read`; Edit = + `user.create|update|delete|ban|unban|set_roles`, `role.create|update|delete`.
- Templates, Locations: View = `.read`; Edit = all four.
- API keys: View = `apikey.read`; Edit = + `apikey.write`; checkbox "See all users' keys" = `apikey.read_all`.
- Settings & logs: View = `settings.read`; Edit = + `settings.write`.
- Checkboxes: "Create nodes" = `node.create`; "Create servers on any node" =
  `server.create`; "Give people access to nodes" = `node.grant_access`;
  Maintenance = `diagnostics.download`, `migration.manage`, `update.trigger`.

Node itself (**Can view / Can manage**): Can view = `node.read`,
`node.view_stats`; Can manage = + `node.update`, `node.manage_allocation`,
`node.agent_control`, `node.create_servers` (shown as "includes creating
servers here; does not include deleting the node").

Servers (**Viewer / Operator / Manager / Full control**):
- Viewer = `server.read`, `console.read`, `file.read`, `backup.read`, `database.read`, `alert.read`.
- Operator = Viewer + `server.start|stop|kill`, `console.write`, `file.write`, `backup.create|download`, `server.schedule`.
- Manager = every server permission except `server.delete|transfer|migrate|suspend|archive|share`; label "everything except delete, move, suspend, archive and sharing".
- Full control = all.

"Custom permissions…" is an action in every section, never a level; a set
matching no level shows "Custom (n)".

## 4. Data model

```prisma
enum GrantScope { panel node node_servers server }

model RoleGrant {
  id          String     @id @default(cuid())
  roleId      String
  role        Role       @relation(fields: [roleId], references: [id], onDelete: Cascade)
  scope       GrantScope
  nodeId      String?    // node/node_servers: one node; null = all nodes (incl. future)
  node        Node?      @relation(fields: [nodeId], references: [id], onDelete: Cascade)
  serverId    String?    // server scope only
  server      Server?    @relation(fields: [serverId], references: [id], onDelete: Cascade)
  permissions String[]
  expiresAt   DateTime?
  createdAt   DateTime   @default(now())
  updatedAt   DateTime   @updatedAt
  @@index([nodeId]) @@index([serverId]) @@index([roleId])
}
// Raw SQL: UNIQUE (roleId, scope, nodeId, serverId) NULLS NOT DISTINCT;
// migration asserts server_version_num >= 150000 (compose ships 16).
// CHECKs: panel ⇒ both null; server ⇒ serverId NOT NULL AND nodeId NULL;
// node/node_servers ⇒ serverId NULL.

model Role {
  ...
  personalForUserId String?  @unique   // FK User, onDelete Cascade; NOT in User.roles
  migratedFrom      String[]            // role ids, personal roles only
}
model ServerAccess { ...; grantedById String? /* FK User, SetNull */ }
model apikey      { ...; grants Json? }
model RbacMigrationNote {
  id String @id @default(cuid()); kind String; userId String?; roleId String?
  detail Json; createdAt DateTime @default(now())
}
model RbacMigrationNoteDismissal { noteId String; userId String; @@id([noteId, userId]) }
```

Scope meanings:
- `panel`: no target.
- `node`: node permissions on one node or all nodes. Any unexpired `node`
  grant makes the node visible and its servers **listed** (name, status,
  owner); listing is not `server.read`.
- `node_servers`: server permissions on every server of one node or all
  nodes. Needs no `node` grant; the node is shown by name only.
- `server`: server permissions on one server; its node is shown by name only.

A personal role holds "Direct access" for one user. It is linked only through
`personalForUserId`, is never in `User.roles`, and never appears in role lists,
member lists, `/me` role names or role CRUD (`PUT/DELETE /roles/:id` reject it).

## 5. Authorization

### 5.1 Compiled grants and Principal (`lib/rbac/`)

```ts
type Compiled = {
  superuser: boolean;
  panel: Set<string>;
  nodeAll: Set<string>;    node: Map<nodeId, Set<string>>;
  serversAll: Set<string>; serversOnNode: Map<nodeId, Set<string>>;
  server: Map<serverId, Set<string>>;      // role server grants ∪ ServerAccess
  roleOnly: Compiled;                        // role grants only (plugin shim)
  minExpiry: Date | null;
};
type Principal = { userId: string; compiled: Compiled; key?: CompiledKey };
```

- Compilation drops grants with `expiresAt <= now` and unions every role, the
  personal role (explicitly) and `ServerAccess`.
- Cache TTL = min(30 s, `minExpiry - now`). Invalidated through
  `broadcastCacheInvalidate` on writes to roles, grants, memberships, personal
  roles, ServerAccess, server owner or node, ban, lock. `compileLive()` bypasses
  the cache for guards, invariants and the better-auth hook.
- Every check takes a `Principal`, never a bare user id, so a key ceiling
  cannot be skipped. With a key, every answer is user ∧ key on the same target.
  `SYSTEM_PRINCIPAL` replaces `SYSTEM_ACTOR` for cron.
- Errors anywhere in resolution **deny** (fail closed).

### 5.2 Checks
- `canPanel(pr, p)`; `canNode(pr, p, nodeId)` = `node[id] ∪ nodeAll ∋ p`.
- `canServer(pr, p, {id, nodeId, ownerId})`: owner → all; else
  `server[id] ∪ serversOnNode[nodeId] ∪ serversAll ∋ p`.
- `requireServer(pr, server, perms, 'all' | 'any')`.
- `loadServerForAction(pr, serverId, perms, {mode, allowSuspended})`: load →
  if the principal cannot **see** the server, 404 (no existence oracle) →
  permission check 403 → suspended 423 unless `allowSuspended`. All
  server-action paths (HTTP, WS, SSE, tasks) use it.
- `canCreateServerOn(pr, nodeId)` = `canPanel('server.create') ||
  canNode('node.create_servers', nodeId)`.
- `listVisibleServers(pr)`, `listVisibleNodes(pr)`,
  `effectiveServerPermissions(pr, server)`, `explain(userId)`.
- `canAnyServer` / `canAnyNode` exist only inside `lib/rbac/`.

### 5.3 Where checks run
- **Declarations.** Every authenticated HTTP route declares exactly one of:
  `rbac: { panel: p }`;
  `rbac: { target: { serverId|nodeId: 'params'|'query'|'body' }, permission: p | p[] | 'handler', mode?, allowSuspended? }`;
  `rbac: { targets: { serverIds|nodeIds: 'body' }, permission, ... }` (every id checked);
  `rbac: { listOnly: true }`;
  `rbac: { self: true }` (own-account and own-resource endpoints).
- **Gate.** `rbacGate(request, reply)` runs the declaration. It sets
  `request.rbacGated = true` and is idempotent. It is invoked by:
  - a global `preHandler` hook — runs when `request.principal` exists (routes
    that authenticated in `onRequest`) and `rbacGated` is false;
  - the tail of `authenticate` when it runs as a route-level `preHandler`
    (Fastify runs route-level preHandlers after global ones, `server.ts:477`,
    so the global hook saw no principal) — detected by `request.principal`
    being newly set **and** the global hook having already run
    (`request.rbacGlobalRan`), not by body state;
  - `requireSessionUser` (SSE) and the plugin and MCP auth paths.
  The body is parsed in both preHandler positions, so all target sources work.
- **`permission: 'handler'`.** The gate loads the target (404/423 per
  `loadServerForAction`) and requires the principal to hold some server
  permission on it; the handler must call `requireServer` with the exact set.
  Used by `PUT /servers/:id` (field families), power routes (`restart` =
  start ∧ stop), admin server actions, bulk actions.
- **CI (runtime, not grep).** A test boots the app, walks the route table and
  for every authenticated route asserts: a declaration exists; a request with
  a principal holding nothing gets 403/404; for `'handler'` routes, a
  principal holding only an unrelated server permission is denied on every
  documented branch (table-driven per route).
- **WebSocket / SSE / SFTP.** Re-resolve the principal per message or emit via
  the compiled cache; subscribe to invalidation and drop subscriptions that no
  longer pass. These transports stay session-only (no API keys), as today.

### 5.4 Escalation guards (`lib/rbac/guards.ts`)
Evaluated on the request's live `Principal` (user ∧ key):
- A role edit is a **diff**. Every added, removed or narrowed grant must be
  covered by the editor:
  - panel: `canPanel` for each permission;
  - `node` on X: each permission in `node[X] ∪ nodeAll`;
  - `node_servers` on X: each permission in `serversOnNode[X] ∪ serversAll`
    (owning or holding individual servers on X does not count);
  - `server` on S: `canServer`;
  - null target: each permission in `nodeAll` / `serversAll`.
- Roles containing `*`, and granting or removing `*`: superuser only
  (`assertCanAffectAdminRole` moves here).
- `node.grant_access` holders edit node grants only, via
  `PATCH /api/v1/roles/:id/node-grants`, with the same coverage rule.
- The same guard applies to role assignment and removal, personal-role edits
  (`user.set_roles` + coverage), shares and invites (`server.share` +
  coverage of the shared permissions), and API-key minting.
- You cannot edit roles you belong to (`roles.ts:336`) or your own personal role.

### 5.5 Protected accounts and invariants
- **Protected account** = superuser, or anyone holding any of `role.update`,
  `user.set_roles`, `settings.write`, or a member of a role marked
  Administrator-level. `settings.read` alone does not make an account
  protected (amended 2026-12-20: read-only settings access cannot escalate).
  Behaviour change: a former `admin.read`-only holder is no longer a protected
  account after migration, because the migration copies the existing
  Administrator-level marker and never sets it. A superuser who wants such an
  account kept superuser-only must mark its role Administrator-level; the
  release notes call this out. On a protected account,
  only a superuser may: change password or email, delete, ban/unban, wipe
  passkeys or 2FA, enforce 2FA, unlink SSO, or remove any of its roles or
  direct access. Self-service endpoints (`routes/auth.ts` profile, better-auth
  account endpoints acting on oneself) are exempt.
- **Last-holder invariant**, computed with the resolver (personal roles
  included): no change may leave zero holders of `*`, or zero holders of each
  of `role.update`, `user.set_roles`, `settings.write`. Applies to role edits,
  membership and direct-access changes, user deletion, ban and self-delete.
- No guard reads `Role.permissions` or role names. `setup.ts` name checks
  become "a superuser exists".

### 5.6 better-auth
- `/api/auth/admin/*` stays **superuser-only**: better-auth enforces its own
  check from the `User.role` column (`admin/routes.mjs:66`, roles at
  `auth.ts:362-378`), so finer mapping cannot work.
- `syncUserAdminRoleColumn` (`administrator` iff superuser) runs on every role,
  grant, membership and direct-access change, plus once for all users during
  migration.
- Password reset in `PUT /admin/users/:id` uses `setUserPassword` and is
  therefore superuser-only; the field is hidden for others with the note
  "Only full administrators can reset passwords."

### 5.7 Plugins
- Manifest `userPermissions[]` gain `scope: 'panel' | 'server'` (default panel).
- `route-table.ts`: panel tokens → `canPanel`; server tokens → `canServer` on
  `:serverId`; a server token on a route without `:serverId` is rejected at
  plugin load.
- `context.hasPermission` / `requirePermission` keep their signatures and
  evaluate `canPanel` on the request `Principal`. For one release a compat
  shim (`lib/rbac/plugin-compat.ts`) answers node- or server-family strings
  against `Principal.compiled.roleOnly` **∧ key ceiling**, target-less — exactly
  today's input (role permissions intersected with the key) — and logs a
  deprecation naming the plugin. New `context.canServer(req, p, serverId)` and
  `context.canNode(req, p, nodeId)`.
- The migration reads plugin manifests from the plugins directory (no runtime
  loader). Tokens of uninstalled plugins and unknown strings go to the panel
  grant verbatim and are reported.

### 5.8 Specific gates
- Deployment token and node API key (`nodes/core.ts:432,596`):
  `canNode('node.agent_control')`.
- SFTP: own connection info, rotation, permanent-token mint, listing and
  revoking **your own** tokens = `file.read` on the server (as today). Listing
  or revoking **other users'** tokens = owner or `canServer('server.share')`.
- Server creation and import: `canCreateServerOn`.
- `/admin/servers` and bulk admin actions: per-server checks via `targets`.
- `GET /users/:id/effective-access`: `user.read`. Direct access PUT:
  `user.set_roles` + guard.
- `GET /nodes/:id/metrics`, `PATCH /nodes/auto-update`: `canNode` per node.
- `admin/users.ts` per-user server access editor (`:605-660`): kept as a share
  writer; each server requires `server.share` + coverage; normalised writes.

## 6. API

### 6.1 Roles
- `GET/PUT /api/v1/roles/:id` → `{ name, description, grants: [{ scope,
  nodeId?, serverId?, permissions, expiresAt? }] }`. PUT replaces grants in one
  transaction under the diff guard.
- `PATCH /api/v1/roles/:id/node-grants` (node and node_servers only).
- `GET/PUT /api/v1/users/:id/direct-access`.
- Errors (RFC 9457, codes in `lib/error-codes`): `ROLE_GRANT_FAMILY_MISMATCH`,
  `ROLE_GRANT_TARGET_NOT_FOUND`, `ROLE_GRANT_ESCALATION`,
  `ROLE_GRANT_INVALID_TARGET`, `ROLE_GRANT_RETIRED_PERMISSION`,
  `RBAC_LAST_HOLDER`, `RBAC_PROTECTED_ACCOUNT`, all with params.
- `POST/DELETE /roles/:id/permissions` and legacy `permissions[]` + `scope`
  bodies: accepted for one release through a translator (§3.2, §7.1);
  responses include a derived `permissions[]`. Marked deprecated.

### 6.2 Legacy adapters (one release)
`/nodes/:id/assign`, `/assign-wildcard`, `/assignments`, `/roles/:id/nodes`,
`/roles/users/:id/nodes`, MCP `assign_node`, `set_role_scope`,
`list_role_nodes`. An adapter assignment writes exactly what §7.1 step 8
writes for that holder (role targets: role-local pairing with the role's node
permissions; user targets: personal role, `node.read` + `node.view_stats`).
Gate: `node.grant_access` + coverage; user targets also need `user.set_roles`.

### 6.3 New reads
`GET /api/v1/users/:id/effective-access`; `GET /api/v1/me/access` (compiled
grants for UI gating); `GET /api/v1/permissions/catalog` (families, levels,
plugin tokens). `/auth/me`, login and register keep a derived `permissions[]`
for one release; no backend code reads it (CI-banned).

### 6.4 API keys
- Storage: `apikey.grants` (role-grant shape) or `allPermissions`.
- Over-scoped keys keep working with the intersection (no blanket 403 from
  `authenticate.ts:207`); the key list shows "Exceeds your current access".
- Minting: an `allPermissions` key may be minted by a session, an
  `allPermissions` key, or a scoped key whose grants cover the user's entire
  live access (today's rule, target-aware). Scoped keys mint only within their
  own grants.
- Migration: §7.1 mapping; scoped strings → scoped grants; `admin.*`
  expanded like roles; `*` kept; keys never gain `server.share` except via
  `admin.write` expansion.

## 7. Migration

Prisma migration: `RoleGrant`, enum, constraints, `Role.personalForUserId`,
`Role.migratedFrom`, `ServerAccess.grantedById`, `apikey.grants`,
`RbacMigrationNote*`. Data script `scripts/migrate-role-grants.ts`, run by the
entrypoint after `migrate deploy`, under `pg_advisory_lock`, in one
transaction, guarded by `SystemSetting.rbacGrantsVersion` plus a checksum of
the old tables (if a rollback period changed them, the next start re-runs the
dry run and rebuilds).

### 7.1 Mapping
1. Normalise every store (§3.2). `ServerAccess` and invite arrays are
   rewritten in place (expansion is additive, so the previous image still
   works). Role and key arrays are not modified; grants are built from them.
2. `*` → panel `['*']`; nothing else for that role.
3. `admin.write` → panel (every panel permission incl. plugin panel tokens) +
   `node` all-nodes (every node permission) + `node_servers` all-nodes (every
   server permission incl. `server.share` and plugin server tokens).
   `admin.read` → the same restricted to reads (+ `settings.read`).
4. Panel-family permissions and unknown strings → panel grant (unknown
   reported).
5. Server-family permissions → `node_servers` all-nodes.
6. Node-family permissions are not granted globally; they feed step 8.
7. `RoleServerGrant` → `server`; `RoleNodeGrant` → `node_servers`.
8. Node pairing (assignments with `nodeId null` map to null-target grants):
   - **Role-local** (assignment and permission on the same role R): on R's
     assigned nodes, `node` with R's node permissions ∪ {`node.read`,
     `node.view_stats`}; if R holds `node.server_manage` or `node.update`, also
     `node.create_servers` and `node.agent_control` in that `node` grant, and a
     `node_servers` grant with every server permission plus `server.share`.
     Expiry = that assignment's expiry.
   - **Assignment with no node permission anywhere**: `node` with `node.read`,
     `node.view_stats` on the holder (role, or the user's personal role).
   - **Cross-role / user-level remainder**: per user, today's dynamic answer
     (assignments from any source × node permissions from any role, at the
     latest unexpired expiry per node) minus what role-local grants give →
     written into the user's personal role with `migratedFrom` set and an
     `RbacMigrationNote`. A one-time snapshot (§8).
   - Roles with node permissions but no assignment among their members:
     nothing granted (as today); noted for the banner.
9. `perm:resourceId` → scoped grant of the permission's family.
10. Union rows with the same unique key.
11. `grantedById` backfilled from accepted invites where matchable.
12. `syncUserAdminRoleColumn` for every user.

`PERMISSION_PRESETS`, seed, setup and the importer write role templates as
grants from day one.

### 7.2 Equivalence proof
Before writing, for every user: panel permissions; each node × node
permission; each server × server permission (incl. `server.suspend`,
`server.archive`, plugin tokens); server creation per node; node and server
list visibility; dashboard counts. Each is answered by the **old route-specific
path** and by the new resolver, at now and just after every distinct expiry.
Output `rbac-migration-report.json` grouped by §8 item. Any difference not
attributable to a §8 item aborts unless `CATALYST_RBAC_ACCEPT_DIFF=1`.
Standalone: `pnpm --filter catalyst-backend rbac:dry-run`.

### 7.3 Rollback
Old tables and role/key columns stay untouched until the removal release;
rollback = redeploy the previous image. Changes made after upgrade are not
visible to the old image (release notes say so). Share and invite
normalisation is additive and safe for the old image.

## 8. Intentional behaviour changes (the complete list)

1. Cross-role node pairing becomes a snapshot in personal roles; later role
   changes no longer combine across roles.
2. Node-assigned users without `node.read` gain `node.read`, `node.view_stats`
   there.
3. Row-exists shares end: shares need the exact permission for metrics, stats
   history and activity, network view, invite list and view, server detail,
   clone source and target, SSE/WS subscribe and the realtime allowlist.
4. Divergent paths (`crud.ts:1300`, `tasks.ts:121`) follow the canonical answer.
5. Over-scoped API keys work with reduced rights instead of 403.
6. Former `admin.write` holders who are not superusers: `User.role` becomes
   `user`; they lose `/api/auth/admin/*` (impersonate, set role, set password)
   and password reset in the user dialog.
7. Plugin `hasPermission` with node or server strings: compat shim for one
   release, then panel-only.
8. `node.assign` holders get `node.grant_access` (narrower than before for
   roles it also implicitly exposed; adapters gated on it).
9. Invite and share management moves from `server.update` (keys) /
   `canManageSubusers` to `server.share`. Owners, superusers, former
   `admin.write` and node-manage pairings hold it; `server.update` holders do not.
10. Managing other users' SFTP tokens moves from owner/`admin.write`/
    `server.update` to owner/`server.share`: `server.update` holders lose it,
    node-manage pairings gain it.
11. `GET /nodes/:id/metrics` and `PATCH /nodes/auto-update` become node-scoped.
12. Account protection extends to every holder of `role.update`,
    `user.set_roles`, `settings.read|write` (previously `*`, `admin.*`).
13. Last-holder protection covers `role.update`, `user.set_roles`,
    `settings.write` in addition to superuser.
14. Unauthorized requests for servers the caller cannot see return 404.
15. Gated panel routes now check sessions too (previously their
    `requiredPermission` declarations only limited API keys); handler checks
    already enforced the same rules, so only error precedence changes.
16. The sidebar badge shows the highest role (superuser role first, then most
    grants) instead of the `User.role` column.

## 9. UI

Vocabulary: panel **Off / View / Edit**; node itself **Can view / Can
manage**; servers **Viewer / Operator / Manager / Full control**; "Custom
permissions…" is an action. Every level shows what it includes and excludes
on hover and in the summary.

### 9.1 Role editor (page `/admin/roles/:id`, replaces `RoleCreatorDialog`)

```
Panel
  Users & roles     ( Off | View | Edit )
  Templates         ( Off | View | Edit )
  Locations         ( Off | View | Edit )
  API keys          ( Off | View | Edit )   [ ] See all users' keys
  Settings & logs   ( Off | View | Edit )
  [ ] Create nodes   [ ] Create servers on any node   [ ] Give people access to nodes
  Maintenance       [ ] Diagnostics  [ ] Migrations  [ ] Panel updates
  ▸ More (individual and plugin permissions)

Nodes                                                     [+ Add nodes]
  Every node     Can view      Servers on it: —                     ✎ 🗑
  node-eu-1      Can manage    Servers on it: Operator   until 31 Jan ✎ 🗑

Servers                                                   [+ Add servers]
  Every server                Viewer                                 ✎ 🗑
  Survival-1 (node-us-2)      Operator                                ✎ 🗑
  Creative   (node-us-2)      Viewer                                  ✎ 🗑
     ⓘ Also gets Operator from node-us-2 — the two add up.

In plain words
  (generated from the exact permission sets)
```

- A Nodes row edits the `node` and `node_servers` grants for one target
  together; each column may be "—". "Until" applies to both; migrated rows
  whose dates differ show both dates.
- "Every server" in the Servers section is the all-nodes `node_servers` grant;
  "Every node" in Nodes is the all-nodes `node` grant (plus its servers column
  for a per-node-wide view). A grant appears in exactly one place.
- Overlap hint whenever a server is also covered by a node row or Every server.
- "Add" = searchable multi-select, then pick levels. Targets the editor cannot
  cover are disabled with the reason.
- Superuser roles: banner "Full access to everything"; any other grants are
  shown read-only as "(redundant)".
- Summary sentence: pure function of the grants, unit tested, i18n'd.

### 9.2 User page
- Role chips (guarded).
- "Direct access" card: the three sections, editing the personal role.
  Subtitle "Access given to this person only, not through a role." Read-only
  with the reason on your own page and on protected accounts for non-superusers.
- "Effective access" card: Panel / Nodes / Servers lines with level and
  sources ("Operator · role Mods", "Owner", "Shared by alice", "Shared",
  "Direct access", "Direct access · migrated from roles A + B").

### 9.3 Server and node pages
Server → "Access" tab: everyone with access and why; shares editable with
`server.share`. Node → "Access" tab: roles and users with grants on this node;
"Edit" opens the role editor or user page.

### 9.4 API keys
Same sections titled "This key may only…", targets limited to what the creator
can cover, plus "Same as my access". Help: "A key never does more than you can."

### 9.5 SFTP page
Your own tokens are always listed and revocable; other users' tokens appear
only with `server.share`.

### 9.6 Migrated-access review
A banner (dismissed **per admin**) links to `RbacMigrationNote` entries: users
whose access became Direct access, and roles with node permissions that had no
node to apply to.

### 9.7 Admin navigation
Driven by `/me/access` family presence (`navSections.ts`, `Sidebar.tsx`), in
the same release as the backend switch.

## 10. Rollout (each step lands green)

0. Live bugs (§2.4), separate change.
1. `lib/rbac/` (vocabulary, normaliser, compiler, checks, guards) over the
   **old** tables via an adapter; property test against the old paths.
2. Schema, data script, dry run, fixture tests (every source, expiring and
   multi-expiry assignments, wildcard assignments, cross-role pairing, scoped
   strings, legacy values in every store, admin bits, plugin tokens, keys,
   duplicates, advisory lock, rollback checksum).
3. Move every path in §2.2 to `lib/rbac/`; add `rbac` declarations to every
   route; `rbacGate`; runtime route test (§5.3). CI ban outside `lib/rbac/`:
   imports from `lib/permissions*`, `lib/server-access*`; identifiers
   `decideServerAccess`, `hasNodeScope`, `ensurePermission`, `hasNodeAccess`,
   `hasGrant`, `permissionMatches`, `isAdminUser`, `getUserAccessibleNodes`,
   `resolveServerPermissions`, `resolveUserPermissions`, `checkPerm`,
   `checkIsAdmin`, `enforceKeyScope`, `canAnyServer`, `canAnyNode`,
   `.permissions.includes(`, reads of `request.user.permissions`. Allowed
   sites: `plugins/context.ts`, `plugins/types.ts`, `plugins/validator.ts`,
   `plugins/capabilities.ts` (its helper renamed `hasCapability`).
4. Roles v2, direct access, node-grants PATCH, adapters, key grants,
   better-auth hook and sync, setup and seed and importer writers, OpenAPI and
   MCP catalog regen, plugin SDK types and docs.
5. Frontend: role editor, user page, Access tabs, key editor, SFTP page,
   review banner, nav; i18n en/fr/ru/zh-CN; browser verification.
6. Docs (`catalyst-doc` roles page, plugin SDK permissions), AGENTS.md.
7. Removal release: drop old tables and columns, `ServerRole` + clone copy,
   adapters, compat shim, derived `permissions[]`.

Tests: resolver unit + property; migration fixtures + equivalence; runtime
route matrix (Viewer, Operator, Manager, panel-read-only, node-only,
server-only, key-limited, expired, suspended → 423, invisible → 404) across
HTTP, WS, SSE, SFTP heartbeat, tasks; guards (diff removals, node_servers,
null targets, protected accounts, last holder incl. personal roles);
better-auth sync; plugin shim with key ceiling; summary generator; editor
round-trip.

## 11. Decisions (assistant's calls)
- Node access = the node itself + servers on it, chosen separately.
- Union only, no deny.
- `*` = superuser; `admin.read/write` expanded into explicit grants.
- Two FK columns, not a polymorphic id.
- Cross-role node pairing preserved once as a visible snapshot, not as ongoing
  semantics.
- better-auth admin surface and password reset are superuser-only.
- New permissions: `settings.read|write`, `node.create_servers`,
  `node.grant_access`, `server.share`, `apikey.read_all`; `server.suspend`
  joins the server family.
- Suspension and visibility handled in `loadServerForAction`, not in grants.
- Over-scoped API keys degrade by intersection.
- Unauthorized access to invisible servers returns 404.

## 12. Left to the builder
- Exact UI copy and summary sentence wording.

## 13. Rules added after review 7 (each replaces the named line)

1. **Protected roles** (replaces the `*`-only rule in §5.4): a role is protected
   if it grants `*`, `role.update`, `user.set_roles` or `settings.write`, is
   marked Administrator-level, or if any member is a protected account
   (`settings.read` alone is excluded; see the §5.5 amendment of 2026-12-20). Editing,
   assigning or removing a protected role, and editing a protected account's
   direct access, are superuser-only. Listed in §8 as a continuation of today's
   `ADMIN_EQUIVALENT_PERMS` guard (`roles-shared.ts:29`), not a change.
2. **Protected-class grants cannot expire**: `*`, `role.update`,
   `user.set_roles`, `settings.write` grants reject `expiresAt`. Banned and
   locked users compile to nothing and never count as holders. better-auth
   `remove-user`/`ban-user` run the last-holder check in the hook.
   Username joins password/email in §5.5; enabling 2FA stays allowed, only
   disabling is protected.
3. **Visibility** (defines §5.2's 404 rule): a server is visible if the
   principal owns it, holds **any** permission on it through `server`,
   `node_servers` or a share, or holds a `node` grant on its node. All of these
   list the server.
4. **SFTP self-service** (replaces §5.8's `file.read`): `file.read` **or**
   `file.write` on the server, as today (`sftp.ts:36`). Own tokens are always
   listed for such users.
5. **API keys and node permissions** (§6.4): node-family key permissions map
   to null-target `node` grants in `apikey.grants`; the user's own grants
   restrict the target.
6. **Legacy adapters** (replaces §6.2's user-target parenthetical): run the
   holder's full step-8 pairing, including `node_servers` and wildcards.
7. **Share editor** (`admin/users.ts:605-660`): coverage is checked for every
   row added **and every row removed**; it becomes a per-row diff.
8. **Personal roles** are rejected by every `/roles/*` endpoint (GET, PATCH
   node-grants, adapters, presets); reachable only via `/users/:id/direct-access`.
9. **Plugins.**
   - `context.auth.assignRoles/removeRoles` (`context.ts:744`) go through the
     role-assignment guard with the plugin acting as a principal holding only
     `user.set_roles` (never superuser): it cannot assign protected roles. Sync
     and cache invalidation run as for any membership change.
   - Shim also maps `admin.read`/`admin.write` to the expanded grant sets for
     one release. `roleOnly` contains only panel and all-target role grants
     (today's `Role.permissions` equivalent) ∧ key ceiling.
   - Server-scoped plugin tokens on UI slots/tabs are evaluated against the
     current page's server; a server token on a route without `:serverId`
     logs a warning for one release instead of failing load.
   - `/api/plugins/:name/*` and `/api/mcp` declare `rbac: { delegated: true }`:
     the gate builds the principal; plugin routes then check their own
     `requiredPermissions` via §5.7; MCP forwards to REST, which is gated.
10. **Clone target** = `canCreateServerOn(targetNode)` plus `server.clone` on
    the source.
11. **Cross-user API keys**: viewing needs `apikey.read_all`; editing or
    deleting another user's key needs `apikey.read_all` + `apikey.write` +
    `user.update`. `admin.read` expansion includes `apikey.read_all`.
12. **Settings coverage**: `settings.read` also gates migration reads and
    `/api/update/check`; `settings.write` gates panel restart (`env.ts:23,137`).
13. **`server.create` checkbox** also grants `server.clone` on all servers
    (matches today's alias).
14. **Frontend**: `/auth/me` derived `permissions[]` keeps legacy synonyms
    (`admin.read`, `admin.write`, `server.update`, `node.update` when their
    expansions are held) for one release; rollout step 5 migrates every
    frontend gate (≈30 files) to `/me/access` checks by permission.
15. **Remove** `prisma/migrate-permissions.ts` and update
    `scripts/diagnose-admin-rbac.mjs` in rollout step 4.
16. **UI**: all-nodes `node_servers` shows only as "Every server" (Servers
    section); the Nodes "Every node" row shows only the `node` grant.
    "Custom permissions…" in Nodes includes `node.delete`. Every protected
    control is disabled with the reason, not only the password field.
17. **§8 additions**: role-protection now keyed on the new grants (item 1);
    paths that accepted only `node.update` (`backups.ts:110`,
    `admin-ops.ts:370`, `bulk-servers.ts:715`, `crud.ts:321`) now also pass
    node-manage pairings; SFTP listing row-exists (`sftp.ts:388`) ends;
    plugin role bridge can no longer assign protected roles.
18. **Step 8 expiry** is computed per expiry interval, not by set subtraction.
19. **Fact fixes**: `syncUserAdminRoleColumn` is `auth.ts:976-1012`; register
    starts at `routes/auth.ts:100`; the boundary type is
    `role-creator/RoleScopePicker.tsx:9` (corrected in §14).

## 14. Rules added after review 8 (each replaces the named line)

1. **Owner access rows.** `create.ts:738` and the transfer at
   `admin-ops.ts:905-923` write a `ServerAccess` row for the owner; the
   transfer never deletes the previous owner's row, so the ex-owner keeps
   full control (**live bug, added to §2.4 and fixed in step 0**: transfer
   deletes the old owner's row unless that user was separately shared).
   New code writes no owner rows (ownership is `Server.ownerId`); migration
   deletes rows whose `userId` equals the current owner and whose set equals
   `OWNER_SERVER_PERMISSIONS`, and reports leftover ex-owner rows in the
   dry run for the admin to keep or remove. §2.1 and §3.2 list both writers.
2. **Plugin role bridge** (replaces §13.9 first bullet): coverage is evaluated
   against a plugin principal holding every non-protected grant (the plugin's
   `roles.assign` capability stays the gate). It may assign or remove any
   non-protected role; protected roles (§13.1) are refused. Guards, sync and
   invalidation run as for any membership change.
3. **Member-based protection** (§13.1) is new and listed in §8. The disabled
   control names the member and the permission ("Alice can change settings,
   so only a full administrator can edit this role").
4. **More §8 entries:** removal coverage in the share editor (§13.7);
   cross-user API-key editing via `apikey.read_all` + `apikey.write` +
   `user.update` (previously `admin.write`); migration reads, update check
   and panel restart moving to `settings.*`; agent-credential minting moving
   to `node.agent_control`; owner-row cleanup (item 1).
5. **`admin.read` expansion** explicitly includes `apikey.read_all` and
   `settings.read`; `admin.write` includes every panel permission.
6. **Step 8 cross-role pairing** writes the same set as the role-local case
   (`node.create_servers`, `node.agent_control`, `node_servers` with every
   server permission + `server.share`) into the personal role. The dry run
   gains dimensions for agent-credential minting and share management per
   server.
7. **Declarations** (replaces §5.3's list): six kinds, adding
   `rbac: { delegated: true }` for `/api/plugins/:name/*` and `/api/mcp`.
   The runtime CI test expects 403/404 for an empty principal except on
   `self` routes (200 for the caller's own resource, 403/404 for another's)
   and `delegated` routes (tested through their own checks).
8. **Every node row** (replaces §9.1's "plus its servers column"): shows only
   the `node` grant; all-node server access appears only as "Every server".
9. **2FA** (replaces §5.5 "enforce 2FA"): on protected accounts, only
   disabling or wiping 2FA is superuser-only; enabling or requiring it is
   allowed.
10. **Last holder** covers role deletion too.
11. **Self-edit** ban does not apply to superusers; a superuser may edit their
    own role subject to the last-holder invariant.
12. **SFTP revocation latency:** heartbeat revalidation uses `compileLive()`
    (no 30 s cache), and role or share changes keep revoking sessions
    immediately (`roles-shared.ts:32`), as today.
13. **Fact fixes (§14, kept):** `AccessBoundary` is at `RoleScopePicker.tsx:9`;
    `/login` starts at `routes/auth.ts:223`; `loadUserPermissions` is at :84;
    39 non-test frontend files reference `admin.read`/`admin.write`; step 5
    migrates all of them.

## 15. Rules added after review 9 (each replaces the named line)

1. **Owner rows** (replaces §14.1's cleanup rule). Writers: `create.ts:738`,
   `admin-ops.ts:910`, `server-clone-persist.ts:159`, `admin/users.ts:847`,
   importer `phases-core.ts:639`; all stop writing owner rows. Migration
   deletes every `ServerAccess` row whose `userId` is the current owner
   (ownership already grants everything). Rows of **former** owners (user had
   no invite and appears in an ownership-transfer audit entry, or the row is a
   superset of any historical `full` set after normalisation) are
   **quarantined**: moved to `RbacQuarantinedShare`, not compiled, and listed in
   the §9.6 banner for the admin to restore or discard. Step 0 fix: the
   transfer deletes the previous owner's row; the share editor can re-add it.
2. **Member-based protection** (replaces §13.1's member clause): a role with a
   protected member may be **assigned to others** by any `user.set_roles`
   holder with coverage; only editing the role's grants, or removing it from a
   protected member, is superuser-only.
3. **Plugin principal** holds `user.set_roles` plus every non-protected grant;
   it may remove non-protected roles from non-protected accounts only.
4. **Protection ignores ban/lock.** Protected status is computed from grants
   regardless of ban or lock; only last-holder counting excludes banned and
   locked users. The last-holder rejection in the better-auth hook returns
   409, and the panel ban fallback (`admin/users.ts:968-1007`) and panel delete
   (`:891`) run the same check directly.
5. **`*` counts as holder** of every permission for the last-holder invariant;
   the invariant is therefore "zero holders of `role.update`,
   `user.set_roles`, `settings.write` counting superusers". Role deletion keeps
   refusing roles with members (`roles.ts:472`); §14.10 is dropped.
6. **Declarations**: `listOnly` routes and the auth-only endpoints
   (`/providers/status`, `/agent/version`, `/permissions/server`,
   `/admin/settings/file-tunnel-upload-limit`, invite accept) declare
   `rbac: { authenticated: true }` (seventh kind). CI expects 200 for an empty
   principal on `listOnly` and `authenticated` routes, with `listOnly` lists empty.
7. **SFTP**: role- or share-granted `file.write` alone may use SFTP
   self-service (widening; listed in §8).
8. **Cross-role node grant** (extends §14.6): the personal-role `node` grant
   carries the user's node permissions from every role ∪ {`node.read`,
   `node.view_stats`}, plus the §14.6 extras. Same for legacy user-target
   adapters, which **merge** into the personal role (never replace).
9. **Plugin compat** (extends §13.9): `roleOnly` is built directly from
   `Role.permissions` arrays (normalised), not from grants, reproducing today's
   input exactly. For one release the plugin route table and `/me/access`
   (`legacyPermissions` field) evaluate legacy strings (`admin.read`,
   `admin.write`, `server.update`, `node.update`) through the shim, so plugin
   admin tabs (`loader.ts:196`) keep working.
10. **Personal roles** are rejected by every role-assignment path:
    `admin/users.ts` `roleIds` and the plugin bridge too.
11. **Scoped panel strings** (`role.update:xyz`) are dropped and reported, never
    widened; scoped node/server strings must reference an existing entity of
    the matching type or are dropped and reported.
12. **UI.**
    - Checking Migrations or Panel updates also grants `settings.read`
      (shown: "includes viewing settings").
    - The `server.clone` that comes with "Create servers on any node" is shown
      in plain words under that checkbox, not as a Servers row.
    - Clone is shown enabled only where the target-node rule passes.
    - "See all users' keys" with Edit adds `user.update` automatically, shown
      as "includes editing users' keys".
13. **§8 additions** (all of these, verbatim):
    - role protection extended to `role.update`/`user.set_roles`/`settings.*`
      holders and protected members (editing only);
    - superuser may edit own role;
    - enabling/requiring 2FA on protected accounts becomes allowed;
    - SFTP self-service with `file.write` only;
    - clone targets require `canCreateServerOn` (a `server.clone`-only role
      can no longer clone onto nodes it has no create rights on);
    - owner rows removed and ex-owner rows quarantined;
    - scoped panel strings dropped.
14. **Fact fixes (§15, kept):** plugin bridge entry points are `context.ts:1390-1394`
    (helper at :744); the script is `catalyst-backend/scripts/diagnose-admin-rbac.mjs`;
    38 non-test frontend files reference `admin.read`/`admin.write`.

## 16. Rules added after review 10 (each replaces the named line)

1. **Two separate computations** (resolves §13.2 vs §15.4):
   - *Runtime authority* (what a user can do now): the compiled principal;
     banned or locked users compile to nothing.
   - *Protected status* and *last-holder counting* read **raw grant rows**.
     Protected status ignores ban/lock. Last-holder counting excludes banned
     and locked users.
2. **`roleOnly`** (replaces §5.1's comment, §13.9 and §15.9): built from the
   normalised `Role.permissions` arrays while that column exists. The compat
   shim, and with it `roleOnly`, is removed in the same removal release that
   drops the column, so it never outlives its source.
3. **Member-based protection** (completes §15.2): removing the role from a
   non-protected member needs only `user.set_roles` + coverage. Only editing
   the role's grants or removing it from a protected member is superuser-only.
4. **Ex-owner quarantine** (replaces §15.1's criteria; no audit-log
   dependency): quarantine every `ServerAccess` row where
   `userId != server.ownerId` and the normalised set is a superset of the
   normalised `OWNER_SERVER_PERMISSIONS`. "Historical full set" is dropped.
   Rows that are legitimate full shares are restored from the banner in one
   click.
5. **SFTP** (resolves §13.4 vs §15.7): today `file.write`-only users pass the
   `SFTP_FILE_ACCESS` check but fail the route `requiredPermission` and key
   scope (`file.read`). So allowing `file.write` alone is a widening; §13.4's
   "as today" is struck and §15.13 stands.
6. **Stuck roles**: a membership removal or role deletion that only removes
   banned or locked holders never trips the last-holder invariant (they never
   counted). Role deletion still requires no **active** members; banned and
   locked members are removed automatically when a superuser deletes the role.
7. **Public routes**: unauthenticated routes (`GET /api/settings/locale` and
   the setup, login, register and health endpoints) declare
   `rbac: { public: true }`. The CI route test requires every route, public or
   not, to carry exactly one declaration.
