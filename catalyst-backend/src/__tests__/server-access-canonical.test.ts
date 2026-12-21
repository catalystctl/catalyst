import { describe, it, expect, afterAll } from "vitest";
import { canAccessServer, SYSTEM_ACTOR } from "../routes/servers/_helpers.js";
import { resolveServerAccess } from "../lib/server-access-guard.js";
import { prisma } from "../db.js";
import { nanoid } from "nanoid";

describe("F28 canAccessServer delegates to decideServerAccess with requiredPermission", () => {
  const roleIds: string[] = [];
  const userIds: string[] = [];

  afterAll(async () => {
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (roleIds.length) await prisma.role.deleteMany({ where: { id: { in: roleIds } } });
  });

  async function userWithRole(perms: string[]) {
    const role = await prisma.role.create({
      data: { name: `f28-role-${nanoid(8)}`, permissions: perms },
    });
    roleIds.push(role.id);
    const user = await prisma.user.create({
      data: {
        email: `f28-${nanoid(8)}@example.com`,
        username: `f28${nanoid(8)}`,
        name: "f28",
        emailVerified: true,
        roles: { connect: { id: role.id } },
      },
    });
    userIds.push(user.id);
    return user.id;
  }

  it("denies a server.start-only role on a read check (no drift with decideServerAccess)", async () => {
    const starter = await userWithRole(["server.start"]);
    const reader = await userWithRole(["server.read"]);
    const server = { id: `srv-${nanoid(8)}`, ownerId: "someone-else", nodeId: `node-${nanoid(8)}` };
    expect(await canAccessServer(starter, server, SYSTEM_ACTOR, "server.read")).toBe(false);
    expect(await canAccessServer(reader, server, SYSTEM_ACTOR, "server.read")).toBe(true);
  });

  it("requires the requested permission on an explicit share", async () => {
    const userId = await userWithRole([]);
    const server = {
      id: `srv-${nanoid(8)}`,
      ownerId: "someone-else",
      nodeId: `node-${nanoid(8)}`,
      access: [{ userId, permissions: ["file.read"] }],
    };

    const clone = await resolveServerAccess(userId, server, "server.clone", { prismaClient: prisma });
    const fileRead = await resolveServerAccess(userId, server, "file.read", { prismaClient: prisma });

    expect(clone.allowed).toBe(false);
    expect(fileRead).toEqual({ allowed: true, reason: "server_access" });
  });

  it("allows an explicit share holding the exact clone grant", async () => {
    const userId = await userWithRole([]);
    const server = {
      id: `srv-${nanoid(8)}`,
      ownerId: "someone-else",
      nodeId: `node-${nanoid(8)}`,
      access: [{ userId, permissions: ["server.clone"] }],
    };

    const decision = await resolveServerAccess(userId, server, "server.clone", { prismaClient: prisma });
    expect(decision).toEqual({ allowed: true, reason: "server_access" });
  });
});
