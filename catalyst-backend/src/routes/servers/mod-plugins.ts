import type { FastifyInstance } from "fastify";
import { createModPluginsContext } from "./mod-plugins-shared.js";
import { modManagerRoutes } from "./mod-plugins-mod.js";
import { pluginManagerRoutes } from "./mod-plugins-plugin.js";

export async function serverModpluginsRoutes(app: FastifyInstance) {
  const ctx = createModPluginsContext(app);
  await modManagerRoutes(app, ctx);
  await pluginManagerRoutes(app, ctx);
}
