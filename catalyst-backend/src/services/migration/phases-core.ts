import { type PterodactylClient } from "./pterodactyl-client.js";
import { type EntityMapper, indexPterodactylAllocations } from "./entity-mapper.js";
import { type MigrationStateManager } from "./migration-state.js";
import crypto from "node:crypto";
import { captureSystemError } from "../../services/error-logger.js";
import type { PrismaClient } from '../../generated/prisma/client.js';
import { EventEmitter } from "node:events";
import type { MigrationEvents } from "./events.js";

export function filterPterodactylServersByScope<T extends { attributes: { id: number; node: number } }>(
  servers: T[],
  scope: "full" | "node" | "server",
  serverIds: Set<number>,
  nodeIds: Set<number>,
): T[] {
  if (scope === "server") return servers.filter((server) => serverIds.has(server.attributes.id));
  if (nodeIds.size === 0) return servers;
  return servers.filter((server) => nodeIds.has(server.attributes.node));
}

export class MigrationCorePhases extends EventEmitter<MigrationEvents> {
  constructor(
    protected prisma: PrismaClient,
    protected logger: any,
    protected app?: any,
  ) {
    super();
  }

  // ========================================================================
  // PHASE: VALIDATE
  // ========================================================================

  protected async phaseValidate(
    jobId: string,
    client: PterodactylClient,
    state: MigrationStateManager
  ) {
    const step = await state.createStep(jobId, "validate", "validate_connection");
    const start = Date.now();

    try {
      await state.updateStepStatus(step.id, "running");

      // Test connection
      const connResult = await client.testConnection();
      if (!connResult.success) {
        throw new Error(`Connection test failed: ${connResult.error}`);
      }

      // Store version info
      await state.updateStepStatus(step.id, "completed", {
        durationMs: Date.now() - start,
        metadata: { version: connResult.version },
      });

      return { total: 1, completed: 1, failed: 0 };
    } catch (err: any) {
      await state.updateStepStatus(step.id, "failed", {
        error: err.message,
        durationMs: Date.now() - start,
      });
      throw err;
    }
  }

  // ========================================================================
  // PHASE: LOCATIONS
  // ========================================================================

  protected async phaseLocations(
    jobId: string,
    client: PterodactylClient,
    mapper: EntityMapper,
    state: MigrationStateManager,
    activeFlag: { cancelled: boolean }
  ) {
    const locations = await client.listLocations();
    let completed = 0;
    let failed = 0;

    // Load completed steps once instead of re-reading the whole phase inside
    // every iteration (O(n^2) on large migrations).
    const existingSteps = await state.getStepsByPhase(jobId, "locations");
    const completedBySource = new Map(
      existingSteps
        .filter((s) => s.status === "completed" && s.sourceId)
        .map((s) => [s.sourceId as string, s] as const)
    );

    for (const loc of locations) {
      if (activeFlag.cancelled) break;

      const ptero = loc.attributes;
      // Skip before creating a step so a resume does not add duplicate rows.
      const alreadyDone = completedBySource.get(String(ptero.id));
      if (alreadyDone) {
        if (alreadyDone.targetId) {
          mapper.locationMap.set(ptero.id, alreadyDone.targetId);
        }
        completed++;
        continue;
      }
      const step = await state.createStep(jobId, "locations", "import_location", String(ptero.id));
      const start = Date.now();

      try {
        await state.updateStepStatus(step.id, "running");

        const mapped = mapper.mapLocation(ptero);

        // Check for existing location with same name
        const existingLoc = await this.prisma.location.findUnique({
          where: { name: mapped.data.name },
        });

        let targetId: string;
        if (existingLoc) {
          targetId = existingLoc.id;
          this.logger.info(
            { pteroId: ptero.id, catalystId: targetId, name: mapped.data.name },
            "Location already exists, mapping"
          );
        } else {
          const created = await this.prisma.location.create({
            data: mapped.data,
          });
          targetId = created.id;
        }

        mapper.locationMap.set(ptero.id, targetId);
        await state.updateStepStatus(step.id, "completed", {
          targetId,
          durationMs: Date.now() - start,
          metadata: { name: ptero.long || ptero.short },
        });
        completed++;
      } catch (err: any) {
        await state.updateStepStatus(step.id, "failed", {
          error: err.message,
          durationMs: Date.now() - start,
        });
        failed++;
        captureSystemError({ level: 'error', component: 'MigrationService', message: `Failed to import location: ${err.message}`, stack: err?.stack, metadata: { jobId, pteroId: ptero.id } }).catch(() => {});
        this.logger.error({ pteroId: ptero.id, error: err.message }, "Failed to import location");
      }
    }

    this.emit("progress", { jobId, phase: "locations", current: completed, total: locations.length, message: `Locations: ${completed}/${locations.length}` });
    return { total: locations.length, completed, failed };
  }

  // ========================================================================
  // PHASE: NODES
  // ========================================================================

  // ========================================================================
  // PHASE: TEMPLATES (Nests + Eggs)
  // ========================================================================

  protected async phaseTemplates(
    jobId: string,
    client: PterodactylClient,
    mapper: EntityMapper,
    state: MigrationStateManager,
    activeFlag: { cancelled: boolean }
  ) {
    const nests = await client.listNests();
    let completed = 0;
    let failed = 0;
    let totalExpected = 0;

    // First count total eggs
    for (const nest of nests) {
      try {
        const eggs = await client.listEggs(nest.attributes.id);
        totalExpected += eggs.length + 1; // +1 for nest itself
      } catch {
        totalExpected += 1;
      }
    }

    // Preload completed template steps once (instead of a phase query per egg).
    const existingTemplateSteps = await state.getStepsByPhase(jobId, "templates");
    const completedTemplateBySource = new Map(
      existingTemplateSteps
        .filter((s) => s.action === "import_template" && s.status === "completed" && s.sourceId)
        .map((s) => [s.sourceId as string, s] as const)
    );

    for (const nest of nests) {
      if (activeFlag.cancelled) break;

      const pteroNest = nest.attributes;

      // Create Nest
      const nestStep = await state.createStep(jobId, "templates", "import_nest", String(pteroNest.id));
      const nestStart = Date.now();
      let catalystNestId: string | undefined;

      try {
        await state.updateStepStatus(nestStep.id, "running");

        // Check existing nest
        const existingNest = await this.prisma.nest.findUnique({
          where: { name: pteroNest.name },
        });

        if (existingNest) {
          catalystNestId = existingNest.id;
        } else {
          const created = await this.prisma.nest.create({
            data: {
              name: pteroNest.name,
              description: pteroNest.description || "",
              author: pteroNest.author || "",
            },
          });
          catalystNestId = created.id;
        }

        mapper.nestMap.set(pteroNest.id, catalystNestId);
        await state.updateStepStatus(nestStep.id, "completed", {
          targetId: catalystNestId,
          durationMs: Date.now() - nestStart,
        });
        completed++;
      } catch (err: any) {
        await state.updateStepStatus(nestStep.id, "failed", {
          error: err.message,
          durationMs: Date.now() - nestStart,
        });
        failed++;
        continue;
      }

      if (!catalystNestId) {
        this.logger.warn({ nestId: pteroNest.id }, "No catalyst nest ID, skipping eggs");
        continue;
      }

      // Create Eggs as ServerTemplates
      let eggs: any[];
      try {
        eggs = await client.listEggs(pteroNest.id);
      } catch {
        this.logger.warn({ nestId: pteroNest.id }, "Failed to list eggs for nest");
        continue;
      }

      for (const egg of eggs) {
        if (activeFlag.cancelled) break;

        let pteroEgg = egg.attributes;
        // Skip already completed before creating a step (no duplicate rows on resume).
        const alreadyDone = completedTemplateBySource.get(String(pteroEgg.id));
        if (alreadyDone) {
          if (alreadyDone.targetId) {
            mapper.eggMap.set(pteroEgg.id, alreadyDone.targetId);
          }
          completed++;
          continue;
        }
        const step = await state.createStep(jobId, "templates", "import_template", String(pteroEgg.id));
        const start = Date.now();

        try {
          await state.updateStepStatus(step.id, "running");

          // If variables weren't included in the list response, fetch the full egg
          if (!pteroEgg.relationships?.variables) {
            try {
              const fullEgg = await client.getEgg(pteroNest.id, pteroEgg.id);
              pteroEgg = fullEgg;
            } catch {
              // Continue without variables
            }
          }

          const mapped = mapper.mapTemplate(pteroEgg, catalystNestId);

          // Check existing template
          const existingTemplate = await this.prisma.serverTemplate.findUnique({
            where: { name: mapped.data.name },
          });

          let targetId: string;
          if (existingTemplate) {
            // Update the existing template
            await this.prisma.serverTemplate.update({
              where: { id: existingTemplate.id },
              data: mapped.data as any,
            });
            targetId = existingTemplate.id;
          } else {
            const created = await this.prisma.serverTemplate.create({
              data: mapped.data as any,
            });
            targetId = created.id;
          }

          mapper.eggMap.set(pteroEgg.id, targetId);
          await state.updateStepStatus(step.id, "completed", {
            targetId,
            durationMs: Date.now() - start,
            metadata: { name: pteroEgg.name, nest: pteroNest.name },
          });
          completed++;
        } catch (err: any) {
          captureSystemError({ level: 'error', component: 'MigrationService', message: `Failed to import egg template: ${err.message}`, stack: err?.stack, metadata: { jobId, pteroEggId: pteroEgg.id, nestId: pteroNest.id } }).catch(() => {});
          this.logger.error({ pteroEggId: pteroEgg.id, nestId: pteroNest.id, err: err.message, stack: err.stack }, "Failed to import egg template");
          await state.updateStepStatus(step.id, "failed", {
            error: err.message,
            durationMs: Date.now() - start,
          });
          failed++;
        }
      }
    }

    this.emit("progress", { jobId, phase: "templates", current: completed, total: totalExpected, message: `Templates: ${completed}/${totalExpected}` });
    return { total: totalExpected, completed, failed };
  }

  // ========================================================================
  // PHASE: USERS
  // ========================================================================

  protected async phaseUsers(
    jobId: string,
    client: PterodactylClient,
    mapper: EntityMapper,
    state: MigrationStateManager,
    activeFlag: { cancelled: boolean }
  ) {
    const users = await client.listUsers();
    let completed = 0;
    let failed = 0;

    // Find or create a default role for migrated users
    let defaultRole = await this.prisma.role.findFirst({
      where: { name: "User" },
    });
    if (!defaultRole) {
      defaultRole = await this.prisma.role.create({
        data: {
          name: "User",
          description: "Default role for migrated users",
          permissions: ["server.read", "server.start", "server.stop", "console.read", "console.write", "file.read", "file.write", "backup.read"],
        },
      });
    }

    for (const userRes of users) {
      if (activeFlag.cancelled) break;

      const ptero = userRes.attributes;
      const step = await state.createStep(jobId, "users", "import_user", String(ptero.id));
      const start = Date.now();

      try {
        await state.updateStepStatus(step.id, "running");

        const mapped = mapper.mapUser(ptero);

        // Check if user already exists (by email)
        const existingUser = await this.prisma.user.findUnique({
          where: { email: mapped.data.email },
        });

        let targetId: string;
        if (existingUser) {
          targetId = existingUser.id;
          this.logger.info(
            { pteroId: ptero.id, email: mapped.data.email },
            "User already exists, mapping"
          );
        } else {
          // Create user with a random password (they'll need to reset)
          const randomPassword = crypto.randomBytes(32).toString("hex");
          const created = await this.prisma.user.create({
            data: {
              ...mapped.data,
              role: mapped.isRootAdmin ? "admin" : "user",
              roles: mapped.isRootAdmin
                ? { connect: { id: defaultRole.id } }
                : { connect: { id: defaultRole.id } },
              // Note: Password will be set via better-auth on first login
              // We create an account record with a placeholder
            },
          });

          // Create an account record so better-auth recognizes this user
          await this.prisma.account.create({
            data: {
              userId: created.id,
              accountId: `pterodactyl_${ptero.id}`,
              providerId: "pterodactyl-migration",
              password: randomPassword,
            },
          });

          targetId = created.id;
        }

        mapper.userMap.set(ptero.id, targetId);
        await state.updateStepStatus(step.id, "completed", {
          targetId,
          durationMs: Date.now() - start,
          metadata: { isRootAdmin: mapped.isRootAdmin, passwordResetRequired: !existingUser },
        });
        completed++;
      } catch (err: any) {
        await state.updateStepStatus(step.id, "failed", {
          error: err.message,
          durationMs: Date.now() - start,
        });
        failed++;
      }
    }

    this.emit("progress", { jobId, phase: "users", current: completed, total: users.length, message: `Users: ${completed}/${users.length}` });
    return { total: users.length, completed, failed };
  }

  // ========================================================================
  // PHASE: SERVERS
  // ========================================================================

  protected async phaseServers(
    jobId: string,
    client: PterodactylClient,
    mapper: EntityMapper,
    state: MigrationStateManager,
    config: any,
    activeFlag: { cancelled: boolean }
  ) {
    const servers = await client.listServers();
    const scope = config.scope || 'full';
    const allowedServerIds = config._allowedPteroServerIds as Set<number> | undefined;
    const allowedNodeIds = config._allowedPteroNodeIds as Set<number> | undefined;
    let completed = 0;
    let failed = 0;

    // Filter servers based on scope. Full/node scopes start with node IDs;
    // publish the resolved server IDs for later per-server phases.
    const filteredServers = filterPterodactylServersByScope(
      servers,
      scope,
      allowedServerIds ?? new Set<number>(),
      allowedNodeIds ?? new Set<number>(),
    );
    config._allowedPteroServerIds = new Set(filteredServers.map((s) => s.attributes.id));

    // Build ptero node→location map (v1.x servers don't have location directly,
    // must resolve through node.location_id)
    if (mapper.pteroNodeLocationMap.size === 0) {
      try {
        const pteroNodes = await client.listNodes();
        for (const nodeRes of pteroNodes) {
          mapper.pteroNodeLocationMap.set(nodeRes.attributes.id, nodeRes.attributes.location_id);
        }
      } catch (err: any) {
        this.logger.warn({ error: err.message }, "Failed to fetch Pterodactyl nodes for location mapping");
      }
    }

    // Fetch Pterodactyl node allocations to build the allocation ID → {ip, port} map.
    // In v1.12.x, servers only return allocation as a numeric ID — we need
    // the actual IP:port from the node allocations endpoint.
    if (mapper.pteroAllocationMap.size === 0) {
      try {
        const pteroNodes = await client.listNodes();
        for (const nodeRes of pteroNodes) {
          try {
            const allocs = await client.getNodeAllocations(nodeRes.attributes.id);
            const indexed = indexPterodactylAllocations(allocs);
            for (const [allocationId, allocation] of indexed.byId) {
              mapper.pteroAllocationMap.set(allocationId, allocation);
            }
            for (const [serverId, allocations] of indexed.byServer) {
              mapper.pteroServerAllocationMap.set(serverId, [
                ...(mapper.pteroServerAllocationMap.get(serverId) || []),
                ...allocations,
              ]);
            }
          } catch {
            // Some nodes may not have allocation endpoint
          }
        }
        this.logger.info(
          { count: mapper.pteroAllocationMap.size },
          "Fetched Pterodactyl allocations for port/IP mapping"
        );
      } catch (err: any) {
        this.logger.warn({ error: err.message }, "Failed to fetch Pterodactyl allocations");
      }
    }

    for (const serverRes of filteredServers) {
      if (activeFlag.cancelled) break;

      const ptero = serverRes.attributes;
      const step = await state.createStep(jobId, "servers", "import_server", String(ptero.id));
      const start = Date.now();

      try {
        await state.updateStepStatus(step.id, "running");

        // Resolve references
        const catalystTemplateId = mapper.eggMap.get(ptero.egg);
        if (!catalystTemplateId) {
          throw new Error(`Egg/template ${ptero.egg} not found in Catalyst`);
        }

        // Get the template for docker_image fallback
        const catalystTemplate = await this.prisma.serverTemplate.findUnique({
          where: { id: catalystTemplateId },
        });

        // Resolve target Catalyst node
        // Per-server scope uses serverNodeMap; full/node scope uses nodeMap
        const catalystNodeId = mapper.serverNodeMap.get(ptero.id)
          || mapper.nodeMap.get(ptero.node);
        if (!catalystNodeId) {
          throw new Error(`No Catalyst node mapped for server ${ptero.id} (node ${ptero.node})`);
        }

        // Resolve location through node (v1.x servers don't have location directly)
        const pteroLocationId = mapper.pteroNodeLocationMap.get(ptero.node) || 0;
        const catalystLocationId = mapper.locationMap.get(pteroLocationId);
        if (!catalystLocationId) {
          throw new Error(`Location not found for server ${ptero.id} (node ${ptero.node}, location ${pteroLocationId})`);
        }

        // Resolve the primary port from the Pterodactyl allocation map
        const pteroAllocationId = typeof ptero.allocation === 'number'
          ? ptero.allocation
          : (ptero.allocation as any)?.id;
        const pteroAlloc = pteroAllocationId
          ? mapper.pteroAllocationMap.get(pteroAllocationId)
          : undefined;
        const primaryPort = pteroAlloc?.port || 25565;

        // Look up the Catalyst NodeAllocation for this port on the target node.
        // This gives us the correct IP that the server should bind to on Catalyst.
        const catalystAllocation = await this.prisma.nodeAllocation.findFirst({
          where: { nodeId: catalystNodeId, port: primaryPort },
          select: { id: true, ip: true, port: true, serverId: true },
        });
        const catalystAllocIp = catalystAllocation?.ip || null;

        // Find server owner — use first admin user as fallback
        const firstAdmin = await this.prisma.user.findFirst({
          where: { role: "admin" },
        });
        const firstUser = firstAdmin || await this.prisma.user.findFirst();
        const ownerId = firstUser?.id;
        if (!ownerId) {
          throw new Error("No user available to assign as server owner");
        }

        const mapped = mapper.mapServer(
          ptero,
          catalystTemplateId,
          catalystNodeId,
          ownerId,
          catalystLocationId,
          catalystTemplate || {},
          catalystAllocIp
        );

        // Check existing server
        const existingServer = await this.prisma.server.findUnique({
          where: { uuid: mapped.data.uuid },
        });

        let targetId: string;
        if (existingServer) {
          targetId = existingServer.id;
          // Update primaryIp/portBindings if they're wrong (from a prior buggy migration)
          if (!existingServer.primaryIp && catalystAllocIp) {
            await this.prisma.server.update({
              where: { id: targetId },
              data: { primaryIp: catalystAllocIp },
            });
            this.logger.info({ uuid: mapped.data.uuid, primaryIp: catalystAllocIp }, "Updated server primaryIp");
          }
          this.logger.info({ uuid: mapped.data.uuid }, "Server already exists, skipping");
        } else {
          const created = await this.prisma.server.create({
            data: mapped.data as any,
          });
          targetId = created.id;

          // Link NodeAllocation records so ports show as "assigned"
          // We already looked up the primary port's allocation above;
          // now handle all ports (primary + additional) from portBindings.
          const portBindings = mapped.data.portBindings as Record<number, number> || {};
          const portsToLink = new Set(Object.values(portBindings).map(Number));

          for (const port of portsToLink) {
            const existingAlloc = await this.prisma.nodeAllocation.findFirst({
              where: {
                nodeId: catalystNodeId,
                port,
                serverId: null,
              },
            });
            if (existingAlloc) {
              // Atomic claim: only link if still unassigned. The prior
              // read-then-update let two concurrent migrations both link the
              // same allocation (duplicate port assignment).
              const claimed = await this.prisma.nodeAllocation.updateMany({
                where: { id: existingAlloc.id, serverId: null },
                data: { serverId: targetId },
              });
              if (claimed.count === 0) {
                // Lost the race — allocation went to another server.
                continue;
              }
            } else {
              // No pre-existing allocation — create one with the allocation IP
              // from the primary port's allocation (same subnet)
              await this.prisma.nodeAllocation.create({
                data: {
                  nodeId: catalystNodeId,
                  serverId: targetId,
                  ip: catalystAllocIp || "0.0.0.0",
                  port,
                },
              }).catch(() => {
                // Unique constraint violation — allocation already linked
              });
            }
          }

          // Grant owner full permissions (same as normal server creation)
          await this.prisma.serverAccess.create({
            data: {
              userId: ownerId,
              serverId: targetId,
              permissions: [
                "server.read",
                "server.start",
                "server.stop",
                "server.install",
                "server.reinstall",
                "server.rebuild",
                "server.transfer",
                "server.schedule",
                "alert.read",
                "alert.create",
                "alert.update",
                "alert.delete",
                "console.read",
                "console.write",
                "file.read",
                "file.write",
                "database.read",
                "database.create",
                "database.rotate",
                "database.delete",
                "backup.read",
                "backup.create",
                "backup.restore",
                "backup.delete",
                "server.delete",
              ],
            },
          }).catch(() => {
            // Ignore duplicate access entries
          });

          // Create the server directory on the target node via file tunnel
          try {
            const node = await this.prisma.node.findUnique({ where: { id: catalystNodeId } });
            if (node?.isOnline) {
              const fileTunnel = (this.app as any)?.fileTunnel;
              if (fileTunnel) {
                await fileTunnel.queueRequest(
                  catalystNodeId,
                  "create",
                  mapped.data.uuid,
                  "/",
                  { isDirectory: true }
                );
                this.logger.info(
                  { serverUuid: mapped.data.uuid, nodeId: catalystNodeId },
                  "Server directory created on node"
                );
              } else {
                this.logger.warn(
                  { nodeId: catalystNodeId },
                  "File tunnel not available, server directory not created"
                );
              }
            } else {
              this.logger.warn(
                { nodeId: catalystNodeId },
                "Node offline, server directory not created"
              );
            }
          } catch (dirErr: any) {
            this.logger.warn(
              { serverUuid: mapped.data.uuid, error: dirErr.message },
              "Failed to create server directory (non-fatal)"
            );
          }
        }

        mapper.serverMap.set(ptero.id, targetId);
        mapper.pteroServerUuidMap.set(ptero.id, ptero.uuid);
        await state.updateStepStatus(step.id, "completed", {
          targetId,
          durationMs: Date.now() - start,
          metadata: { name: ptero.name, uuid: mapped.data.uuid },
        });
        completed++;
      } catch (err: any) {
        await state.updateStepStatus(step.id, "failed", {
          error: err.message,
          durationMs: Date.now() - start,
        });
        failed++;
        captureSystemError({ level: 'error', component: 'MigrationService', message: `Failed to import server: ${err.message}`, stack: err?.stack, metadata: { jobId, pteroId: ptero.id } }).catch(() => {});
        this.logger.error({ pteroId: ptero.id, error: err.message }, "Failed to import server");
      }
    }

    this.emit("progress", { jobId, phase: "servers", current: completed, total: filteredServers.length, message: `Servers: ${completed}/${filteredServers.length}` });
    return { total: filteredServers.length, completed, failed };
  }

}
