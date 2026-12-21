/**
 * Personal Direct access role creation shared by the Direct access endpoint
 * and the legacy node-assignment adapter (design spec §6.1 / §6.2).
 */
import type { PrismaClient } from '../../generated/prisma/client.js';

export const personalRoleSelect = {
  id: true,
  name: true,
  permissions: true,
  personalForUserId: true,
  grants: {
    select: {
      id: true,
      roleId: true,
      scope: true,
      nodeId: true,
      serverId: true,
      permissions: true,
      expiresAt: true,
      createdAt: true,
    },
  },
} as const;

export interface PersonalRoleRecord {
  id: string;
  name: string;
  permissions: string[];
  personalForUserId: string | null;
  grants: Array<{
    id: string;
    roleId: string;
    scope: 'panel' | 'node' | 'node_servers' | 'server';
    nodeId: string | null;
    serverId: string | null;
    permissions: string[];
    expiresAt: Date | null;
    createdAt: Date;
  }>;
}

export async function ensurePersonalRole(
  client: PrismaClient,
  userId: string,
): Promise<PersonalRoleRecord> {
  const existing = await client.role.findUnique({
    where: { personalForUserId: userId },
    select: personalRoleSelect,
  }) as unknown as PersonalRoleRecord | null;
  if (existing !== null) return existing;
  const created = await client.role.create({
    data: {
      name: `Direct access (${userId})`,
      description: 'Personal Direct access; this role cannot be assigned to anyone else.',
      permissions: [],
      personalForUserId: userId,
      migratedFrom: [],
      administratorLevel: false,
    },
    select: personalRoleSelect,
  }) as unknown as PersonalRoleRecord;
  return created;
}
