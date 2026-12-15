import type { FastifyInstance } from "fastify";
import { createRoutes } from "./create.js";
import { cloneRoutes } from "./clone.js";
import { crudRoutes } from "./crud.js";

export async function serverCoreRoutes(app: FastifyInstance) {
  await createRoutes(app);
  await cloneRoutes(app);
  await crudRoutes(app);
}
