import type { FastifyInstance } from "fastify";
import { installRoutes } from "./install.js";
import { powerControlRoutes } from "./power-control.js";

export { dispatchInstallCommand, InstallClaimConflictError } from "./install.js";

export async function serverPowerRoutes(app: FastifyInstance) {
  await installRoutes(app);
  await powerControlRoutes(app);
}
