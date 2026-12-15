import type { FastifyInstance } from "fastify";
import { registerNodeCoreRoutes } from "./nodes/core.js";
import { registerNodeAllocationRoutes } from "./nodes/allocations.js";
import { registerNodeAssignmentRoutes } from "./nodes/assignments.js";
import { registerNodeImportRoutes } from "./nodes/import.js";
import { registerNodeAgentRoutes } from "./nodes/agent.js";

export async function nodeRoutes(app: FastifyInstance) {
  await registerNodeCoreRoutes(app);
  await registerNodeAllocationRoutes(app);
  await registerNodeAssignmentRoutes(app);
  await registerNodeImportRoutes(app);
  await registerNodeAgentRoutes(app);
}
