import { describe, it, expect, afterAll } from "vitest";
import { canAccessServer, SYSTEM_ACTOR } from "../routes/servers/_helpers.js";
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
});
