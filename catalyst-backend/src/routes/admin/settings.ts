import type { FastifyInstance } from 'fastify';
import type { AdminDeps } from './shared.js';
import { settingsCoreRoutes } from './settings-core.js';
import { settingsInfraRoutes } from './settings-infra.js';
import { settingsMiscRoutes } from './settings-misc.js';

export async function registerAdminSettingsRoutes(app: FastifyInstance, deps: AdminDeps) {
  await settingsCoreRoutes(app, deps);
  await settingsInfraRoutes(app, deps);
  await settingsMiscRoutes(app, deps);
}
