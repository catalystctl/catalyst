// Types
export type {
  PluginManifest,
  PluginLifecycle,
  PluginCollectionAPI,
  PluginCollectionOptions,
  PluginRouteHandler,
  PluginMiddlewareHandler,
  PluginWebSocketHandler,
  PluginTaskHandler,
  PluginEventHandler,
  PluginBackendContext,
  TypedPluginContext,
  ScopedPluginDB,
  LoggerLike,
  PluginRouteOptions,
} from './types.js';

// Config
export { defineConfig, configField, createConfigSchema } from './config.js';
export type { ConfigFieldDef } from './config.js';

// Licensing — types only at the root. The runtime helpers live behind
// `@catalyst/plugin-sdk/licensing` and use `node:crypto`, so they must not be
// pulled into a bundle that imports the root entry.
export type {
  PluginLicensing,
  PluginRuntimeContext,
  ActivateOptions,
  Activation,
} from './licensing.js';

// Permissions
export { definePermissions, defineUserPermissions } from './permissions.js';
export type {
  PermissionDefinition,
  PermissionsManifestFragment,
  UserPermissionDefinition,
  UserPermissionsManifestFragment,
} from './permissions.js';

// Storage
export { createTypedCollection } from './storage.js';
export type { TypedCollection } from './storage.js';

// Routes
export { defineRoutes, PluginRouteBuilder } from './routes.js';
export type { RouteDefinition } from './routes.js';

// Manifest validation + platform version requirement
export {
  validatePluginManifest,
  collectManifestErrors,
  CATALYST_MIN_VERSION,
} from './manifest.js';
export type { PluginHttpRequest, PluginHttpReply } from './types.js';

// Typed context (was previously unexported dead code)
export { createTypedContext, defineTypedContext } from './context.js';

// Testing
export {
  createMockLogger,
  createMockCollection,
  createMockContext,
  createTestPlugin,
  TestPluginHarness,
} from './testing.js';
export type { MockContext } from './testing.js';
