/**
 * Regression: node assignment alone must NOT bypass ensureServerAccess.
 * Tests the pure decideServerAccess helper extracted from ensureServerAccess.
 */
import { describe, it, expect } from "vitest";
import { decideServerAccess, isFullAdminRole, canManageViaNode } from "../lib/server-access.js";
import { hasGrant, isReadPermission, permissionMatches } from "../lib/permissions.js";

describe("decideServerAccess — node-access no longer bypasses", () => {
  it("allows the server owner without extra grants", () => {
    const result = decideServerAccess({
      isOwner: true,
      hasExplicitServerAccess: false,
      rolePermissions: [],
      hasNodeAccess: false,
    });
    expect(result).toEqual({ allowed: true, reason: "owner" });
  });

  it("allows explicit per-server ServerAccess grants", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: true,
      rolePermissions: [],
      hasNodeAccess: false,
    });
    expect(result).toEqual({ allowed: true, reason: "server_access" });
  });

  it("allows global wildcard / admin.write", () => {
    expect(
      decideServerAccess({
        isOwner: false,
        hasExplicitServerAccess: false,
        rolePermissions: ["*"],
        hasNodeAccess: false,
      }),
    ).toEqual({ allowed: true, reason: "admin" });

    expect(
      decideServerAccess({
        isOwner: false,
        hasExplicitServerAccess: false,
        rolePermissions: ["admin.write"],
        hasNodeAccess: false,
      }),
    ).toEqual({ allowed: true, reason: "admin" });
  });

  it("DENIES node access alone (the historical bypass)", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["node.read", "server.read"],
      hasNodeAccess: true,
    });
    expect(result.allowed).toBe(false);
    expect(result).toEqual({ allowed: false, reason: "forbidden" });
  });

  it("DENIES node access with only admin.read (not write)", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["admin.read"],
      hasNodeAccess: true,
    });
    expect(result.allowed).toBe(false);
  });

  it("allows node access only when paired with node.update", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["node.update"],
      hasNodeAccess: true,
    });
    expect(result).toEqual({ allowed: true, reason: "node_manage" });
  });

  it("allows node access paired with node.server_manage (split value)", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["node.server_manage"],
      hasNodeAccess: true,
    });
    expect(result).toEqual({ allowed: true, reason: "node_manage" });
  });

  it("DENIES node.server_manage without node assignment", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["node.server_manage"],
      hasNodeAccess: false,
    });
    expect(result.allowed).toBe(false);
  });

  it("DENIES node.update without hasNodeAccess", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["node.update"],
      hasNodeAccess: false,
    });
    expect(result.allowed).toBe(false);
  });

  it("DENIES completely unprivileged users", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: [],
      hasNodeAccess: false,
    });
    expect(result.allowed).toBe(false);
  });

  it("owner wins even when other flags are falsey", () => {
    const result = decideServerAccess({
      isOwner: true,
      hasExplicitServerAccess: false,
      rolePermissions: [],
      hasNodeAccess: false,
    });
    expect(result.reason).toBe("owner");
  });

  it("DENIES server.read alone without ownership or grants", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["server.read", "server.start", "file.write"],
      hasNodeAccess: false,
    });
    expect(result).toEqual({ allowed: false, reason: "forbidden" });
  });

  it("explicit ServerAccess wins over bare node assignment", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: true,
      rolePermissions: ["server.read"],
      hasNodeAccess: true,
    });
    expect(result).toEqual({ allowed: true, reason: "server_access" });
  });
});

describe("isFullAdminRole / canManageViaNode helpers", () => {
  it("isFullAdminRole requires * or admin.write (not admin.read)", () => {
    expect(isFullAdminRole(["*"])).toBe(true);
    expect(isFullAdminRole(["admin.write"])).toBe(true);
    expect(isFullAdminRole(["admin.read"])).toBe(false);
    expect(isFullAdminRole(["node.update"])).toBe(false);
    expect(isFullAdminRole([])).toBe(false);
  });

  it("canManageViaNode requires both assignment and the node-manage path", () => {
    expect(canManageViaNode(true, ["node.update"])).toBe(true);
    expect(canManageViaNode(true, ["node.server_manage"])).toBe(true);
    expect(canManageViaNode(true, ["node.read"])).toBe(false);
    expect(canManageViaNode(true, ["node.agent_control"])).toBe(false);
    expect(canManageViaNode(false, ["node.update"])).toBe(false);
    expect(canManageViaNode(false, [])).toBe(false);
  });
});

describe("decideServerAccess — requiredPermission (global role grants)", () => {
  it("allows when a global role grants the exact required permission", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["server.start"],
      hasNodeAccess: false,
      requiredPermission: "server.start",
    });
    expect(result).toEqual({ allowed: true, reason: "role_permission" });
  });

  it("legacy 'server.stop' role satisfies requiredPermission 'server.kill'", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["server.stop"],
      hasNodeAccess: false,
      requiredPermission: "server.kill",
    });
    expect(result).toEqual({ allowed: true, reason: "role_permission" });
  });

  it("legacy 'server.update' satisfies 'server.storage' (row path uses hasGrant)", () => {
    // ensureServerAccess checks explicit ServerAccess rows with
    // hasGrant(row.permissions, permission) — the same alias matrix.
    expect(hasGrant(["server.update"], "server.storage")).toBe(true);
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["server.update"],
      hasNodeAccess: false,
      requiredPermission: "server.storage",
    });
    expect(result).toEqual({ allowed: true, reason: "role_permission" });
  });

  it("one-directional: new narrow values never satisfy old broad requirements", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["server.kill"],
      hasNodeAccess: false,
      requiredPermission: "server.stop",
    });
    expect(result).toEqual({ allowed: false, reason: "forbidden" });
  });

  it("no admin-bit double-fire: admin.read write requests still fail", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["admin.read"],
      hasNodeAccess: false,
      requiredPermission: "server.start",
    });
    expect(result).toEqual({ allowed: false, reason: "forbidden" });
  });

  it("admin.read read requests resolve as admin_read, not role_permission", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["admin.read"],
      hasNodeAccess: false,
      requiredPermission: "server.read",
    });
    expect(result).toEqual({ allowed: true, reason: "admin_read" });
  });

  it("denies when the role holds a DIFFERENT server permission", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["server.start"],
      hasNodeAccess: false,
      requiredPermission: "server.stop",
    });
    expect(result).toEqual({ allowed: false, reason: "forbidden" });
  });

  it("denies when requiredPermission is set but no role grant exists", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: [],
      hasNodeAccess: false,
      requiredPermission: "backup.create",
    });
    expect(result).toEqual({ allowed: false, reason: "forbidden" });
  });

  it("admin.write still wins over a missing required permission", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["admin.write"],
      hasNodeAccess: false,
      requiredPermission: "backup.create",
    });
    expect(result).toEqual({ allowed: true, reason: "admin" });
  });

  it("explicit ServerAccess grants access regardless of requiredPermission", () => {
    // The caller is responsible for checking the access row's permissions;
    // the decision only distinguishes the grant source.
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: true,
      rolePermissions: [],
      hasNodeAccess: false,
      requiredPermission: "file.write",
    });
    expect(result).toEqual({ allowed: true, reason: "server_access" });
  });

  it("role_permission is checked before the node_manage path", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["server.start", "node.update"],
      hasNodeAccess: true,
      requiredPermission: "server.start",
    });
    expect(result).toEqual({ allowed: true, reason: "role_permission" });
  });

  it("node_manage still applies when the role lacks the required permission", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["node.update"],
      hasNodeAccess: true,
      requiredPermission: "server.start",
    });
    expect(result).toEqual({ allowed: true, reason: "node_manage" });
  });

  it("owner bypasses requiredPermission entirely", () => {
    const result = decideServerAccess({
      isOwner: true,
      hasExplicitServerAccess: false,
      rolePermissions: [],
      hasNodeAccess: false,
      requiredPermission: "file.write",
    });
    expect(result).toEqual({ allowed: true, reason: "owner" });
  });
});

describe("decideServerAccess — admin.read is read-everything", () => {
  it("allows admin.read for read permissions", () => {
    for (const requiredPermission of [
      "server.read",
      "console.read",
      "file.read",
      "backup.read",
      "backup.download",
      "database.read",
      "alert.read",
    ]) {
      const result = decideServerAccess({
        isOwner: false,
        hasExplicitServerAccess: false,
        rolePermissions: ["admin.read"],
        hasNodeAccess: false,
        requiredPermission,
      });
      expect(result).toEqual({ allowed: true, reason: "admin_read" });
    }
  });

  it("DENIES admin.read for write permissions", () => {
    for (const requiredPermission of [
      "server.start",
      "server.stop",
      "server.delete",
      "server.suspend",
      "server.update",
      "file.write",
      "console.write",
      "backup.create",
      "backup.restore",
    ]) {
      const result = decideServerAccess({
        isOwner: false,
        hasExplicitServerAccess: false,
        rolePermissions: ["admin.read"],
        hasNodeAccess: false,
        requiredPermission,
      });
      expect(result.allowed).toBe(false);
    }
  });

  it("still DENIES admin.read without a requiredPermission (not a manage grant)", () => {
    const result = decideServerAccess({
      isOwner: false,
      hasExplicitServerAccess: false,
      rolePermissions: ["admin.read"],
      hasNodeAccess: false,
    });
    expect(result.allowed).toBe(false);
  });
});

describe("hasGrant — non-admin permissions stay exact", () => {
  it("specific grants match only themselves", () => {
    expect(hasGrant(["server.start"], "server.start")).toBe(true);
    expect(hasGrant(["server.start"], "server.stop")).toBe(false);
    expect(hasGrant(["file.read"], "file.write")).toBe(false);
    expect(hasGrant(["file.write"], "file.read")).toBe(false);
    expect(hasGrant(["backup.create"], "backup.delete")).toBe(false);
    expect(hasGrant(["console.read"], "console.write")).toBe(false);
    expect(hasGrant(["node.read"], "node.delete")).toBe(false);
  });

  it("admin.write grants concrete permissions but not *", () => {
    expect(hasGrant(["admin.write"], "server.delete")).toBe(true);
    expect(hasGrant(["admin.write"], "user.set_roles")).toBe(true);
    expect(hasGrant(["admin.write"], "apikey.manage")).toBe(true);
    expect(hasGrant(["admin.write"], "admin.read")).toBe(true);
    expect(hasGrant(["admin.write"], "*")).toBe(false);
  });

  it("admin.read grants reads only", () => {
    expect(hasGrant(["admin.read"], "server.read")).toBe(true);
    expect(hasGrant(["admin.read"], "backup.download")).toBe(true);
    expect(hasGrant(["admin.read"], "node.view_stats")).toBe(true);
    expect(hasGrant(["admin.read"], "server.create")).toBe(false);
    expect(hasGrant(["admin.read"], "user.ban")).toBe(false);
    expect(hasGrant(["admin.read"], "apikey.manage")).toBe(false);
    expect(hasGrant(["admin.read"], "admin.write")).toBe(false);
    expect(hasGrant(["admin.read"], "*")).toBe(false);
  });

  it("* grants everything including *", () => {
    expect(hasGrant(["*"], "*")).toBe(true);
    expect(hasGrant(["*"], "server.delete")).toBe(true);
    expect(hasGrant(["*"], "admin.write")).toBe(true);
  });
});

describe("hasGrant — legacy split aliases (wave 1)", () => {
  it("expands legacy split values to their new targets", () => {
    expect(hasGrant(["server.update"], "server.network")).toBe(true);
    expect(hasGrant(["server.update"], "server.storage")).toBe(true);
    expect(hasGrant(["server.update"], "server.update")).toBe(true);
    expect(hasGrant(["apikey.manage"], "apikey.read")).toBe(true);
    expect(hasGrant(["apikey.manage"], "apikey.write")).toBe(true);
    expect(hasGrant(["apikey.manage"], "apikey.manage")).toBe(true);
    expect(hasGrant(["node.update"], "node.server_manage")).toBe(true);
    expect(hasGrant(["node.update"], "node.agent_control")).toBe(true);
    expect(hasGrant(["node.update"], "node.update")).toBe(true);
    expect(hasGrant(["server.suspend"], "server.archive")).toBe(true);
    expect(hasGrant(["server.transfer"], "server.migrate")).toBe(true);
    expect(hasGrant(["server.create"], "server.clone")).toBe(true);
    expect(hasGrant(["server.stop"], "server.kill")).toBe(true);
  });

  it("is one-directional — new values never satisfy old broad checks", () => {
    expect(hasGrant(["server.network"], "server.update")).toBe(false);
    expect(hasGrant(["server.storage"], "server.update")).toBe(false);
    expect(hasGrant(["apikey.read"], "apikey.manage")).toBe(false);
    expect(hasGrant(["apikey.write"], "apikey.manage")).toBe(false);
    expect(hasGrant(["node.server_manage"], "node.update")).toBe(false);
    expect(hasGrant(["server.kill"], "server.stop")).toBe(false);
    expect(hasGrant(["server.clone"], "server.create")).toBe(false);
  });

  it("does not bleed across permission families", () => {
    expect(hasGrant(["server.update"], "apikey.read")).toBe(false);
    expect(hasGrant(["node.update"], "server.network")).toBe(false);
    expect(hasGrant(["apikey.manage"], "server.network")).toBe(false);
  });

  it("keeps the admin-bit semantics on top of aliases", () => {
    expect(hasGrant(["server.update", "admin.read"], "server.read")).toBe(true);
    expect(hasGrant(["server.update", "admin.read"], "server.network")).toBe(true);
    expect(hasGrant(["admin.write"], "server.network")).toBe(true);
    expect(hasGrant(["server.update"], "*")).toBe(false);
    expect(hasGrant([], "server.read")).toBe(false);
  });
});

describe("isReadPermission — declared read set (wave 1)", () => {
  it("accepts the canonical read values", () => {
    for (const perm of [
      "admin.read", "apikey.read", "server.read", "backup.read",
      "file.read", "console.read", "database.read", "alert.read",
      "node.read", "location.read", "template.read", "user.read",
      "role.read", "node.view_stats", "backup.download", "diagnostics.download",
    ]) {
      expect(isReadPermission(perm)).toBe(true);
    }
  });

  it("rejects every write/capability value, new and old", () => {
    for (const perm of [
      "admin.write", "apikey.manage", "apikey.write", "server.start",
      "server.stop", "server.kill", "server.network", "server.storage",
      "server.archive", "server.migrate", "server.clone", "server.update",
      "node.server_manage", "node.agent_control", "node.update",
      "mods.manage", "plugins.manage", "migration.manage", "update.trigger",
    ]) {
      expect(isReadPermission(perm)).toBe(false);
    }
  });

  it("uses the declared set, not the .read suffix", () => {
    // Uncataloged strings ending in .read are NOT reads anymore — the
    // declared READ_PERMISSIONS set is the single source.
    expect(isReadPermission("uncataloged.read")).toBe(false);
    expect(isReadPermission("")).toBe(false);
  });
});

describe("permissionMatches — legacy alias handling (wave 1)", () => {
  it("matches unscoped legacy grants against split targets", () => {
    expect(permissionMatches("server.update", "server.network")).toBe(true);
    expect(permissionMatches("apikey.manage", "apikey.write")).toBe(true);
    expect(permissionMatches("node.update", "node.server_manage")).toBe(true);
    expect(permissionMatches("server.stop", "server.kill")).toBe(true);
  });

  it("does not expand scoped legacy grants", () => {
    // Scope-suffixed strings stay narrow — 'server.update:node_1' does not
    // become 'server.network:node_1'.
    expect(permissionMatches("server.update:node_1", "server.network", "node_1")).toBe(false);
    expect(permissionMatches("server.update:node_1", "server.update", "node_1")).toBe(true);
  });

  it("keeps admin-bit scoping semantics unchanged", () => {
    expect(permissionMatches("admin.write", "server.network")).toBe(true);
    expect(permissionMatches("admin.read", "server.network")).toBe(false);
    expect(permissionMatches("admin.read", "backup.read")).toBe(true);
    expect(permissionMatches("admin.write:node_1", "server.read")).toBe(false);
  });
});
