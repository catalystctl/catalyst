import type { FastifyInstance } from 'fastify';
import { createAdminDeps } from './admin/shared.js';
import { registerAdminUsersRoutes } from './admin/users.js';
import { registerAdminServersRoutes } from './admin/servers.js';
import { registerAdminLogsRoutes } from './admin/logs.js';
import { registerAdminSettingsRoutes } from './admin/settings.js';

export async function adminRoutes(app: FastifyInstance) {
  const deps = createAdminDeps(app);
  await registerAdminUsersRoutes(app, deps);
  await registerAdminServersRoutes(app, deps);
  await registerAdminLogsRoutes(app, deps);
  await registerAdminSettingsRoutes(app, deps);
}
