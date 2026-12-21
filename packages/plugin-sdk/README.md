# @catalyst/plugin-sdk

Official SDK for building Catalyst plugins (backend + frontend).

## Installation

The SDK is **not published to npm** — it is a workspace package inside this
monorepo, and plugins consume it in two ways:

- **Frontend plugin code** imports `@catalyst/plugin-sdk/frontend`. The panel's
  Vite config aliases that specifier to `packages/plugin-sdk/src/frontend/index.ts`
  (`catalyst-frontend/vite.config.ts`), so plugin frontends bundled by the panel
  need no install step.
- **Authoring / standalone builds** use the built package. Build it first:

  ```bash
  pnpm install
  pnpm --filter @catalyst/plugin-sdk run build        # tsc → packages/plugin-sdk/dist
  pnpm --dir packages/plugin-sdk/cli run build       # → packages/plugin-sdk/cli/dist
  ```

  Backend plugin code receives its `context` from the host and needs no SDK
  import at runtime.

Peer dependencies (both optional): `fastify` ^5, `react` ^19.

## Package entry points

| Import | Purpose |
|--------|---------|
| `@catalyst/plugin-sdk` | Config, routes, typed collections, typed context, types |
| `@catalyst/plugin-sdk/frontend` | `createFrontendPlugin`, `createPluginApi`, `PluginErrorBoundary` |
| `@catalyst/plugin-sdk/testing` | Mock context + lifecycle harness |
| `@catalyst/plugin-sdk/config` | `defineConfig`, `configField`, `createConfigSchema` |
| `@catalyst/plugin-sdk/routes` | `defineRoutes`, `PluginRouteBuilder` |
| `@catalyst/plugin-sdk/storage` | `createTypedCollection` |
| `@catalyst/plugin-sdk/context` | `createTypedContext`, `defineTypedContext` |
| `@catalyst/plugin-sdk/licensing` | `activateLicense`, `loadLicensedModule` (uses `node:crypto`; not re-exported from the root) |

## Quick start (backend)

Backend plugin code receives its `context` from the host and needs **no SDK
import at runtime** (the panel stages plugins without `node_modules`). Build
route objects inline, exactly like the scaffolded templates
(`packages/plugin-sdk/templates/`):

```typescript
interface PluginContext {
  logger: { info(...args: unknown[]): void };
  registerRoute(route: { method: string; url: string; handler: (request: any, reply: any) => any }): void;
  getConfig<T = unknown>(key: string): T | undefined;
  on(event: string, handler: (data: any) => void | Promise<void>): void;
  scheduleTask(cron: string, handler: () => void | Promise<void>): void;
}

export default {
  async onLoad(context: PluginContext) {
    context.registerRoute({
      method: 'GET',
      url: '/hello',
      handler: async () => {
        // getConfig returns resolved VALUES (defaults), not schema objects
        const greeting = context.getConfig<string>('greeting') ?? 'Hello!';
        return { success: true, message: greeting };
      },
    });
  },

  async onEnable(context: PluginContext) {
    // Host emits server:started / server:stopped from power routes
    context.on('server:started', async ({ serverId }) => {
      context.logger.info({ serverId }, 'server up');
    });

    // Prefer context.getUserId(request) — host auth uses request.user.userId
    context.scheduleTask('*/5 * * * *', async () => {
      /* … */
    });
  },
};
```

The SDK's `defineRoutes`, `createConfigSchema`, `createTypedContext` and
testing helpers are authoring/build-time tools (`@catalyst/plugin-sdk`,
`@catalyst/plugin-sdk/testing`). Bundle them into your bootstrap if you use
them at runtime, or keep handlers self-contained like the templates.

### Auth + permissions helpers

```typescript
context.registerRoute({
  method: 'POST',
  url: '/admin-action',
  preHandler: context.requirePermission('admin.write'),
  handler: async (request, reply) => {
    const userId = context.getUserId(request);
    return { success: true, userId };
  },
});
```

`hasPermission` and `requirePermission` retain their target-less compatibility
behavior. For a concrete server or node, use the target-aware host checks so
owner grants, node/server grants and API-key ceilings are evaluated on that
target. They are optional when supporting older panel hosts, so fail closed if
they are unavailable:

```typescript
const allowed = await context.canServer?.(request, 'server.update', serverId) ?? false;
const nodeAllowed = await context.canNode?.(request, 'node.read', nodeId) ?? false;
```

A manifest `userPermissions` entry accepts `scope: 'panel' | 'server'` (default
`'panel'`). Server-scoped custom tokens can then be checked with `canServer`.

### Middleware and route hooks

`registerMiddleware()` installs plugin-wide middleware: it runs for every route
the plugin registers, before the route handler.

```typescript
context.registerMiddleware((request, reply, done) => {
  request.pluginStartedAt = Date.now();
  done();
});
```

Route-scoped middleware is **not supported**. Calling
`registerMiddleware(handler, { scope: 'route' })` throws instead of silently
registering a callback that never runs. For route-specific behavior, attach
`onRequest` or `preHandler` hooks directly to `registerRoute()`:

```typescript
context.registerRoute({
  method: 'GET',
  url: '/reports',
  preHandler: async (request, reply) => {
    // Runs after host authentication and before the handler.
  },
  handler: async () => ({ success: true }),
});
```

Both hooks accept a single function or an array. Host authentication always
runs first; a hook that sends a response stops the chain.

### Typed context

```typescript
import { z } from 'zod';
import { createTypedContext } from '@catalyst/plugin-sdk';

const configSchema = { greeting: z.string().default('Hi') };
const events = { 'task-done': z.object({ id: z.string() }) };

export default {
  async onLoad(raw) {
    const ctx = createTypedContext(raw, configSchema, events);
    ctx.getConfig('greeting'); // 'Hi' when unset — defaults are parsed once at load
    // Every host capability is preserved: ctx.getUserId, ctx.requirePermission,
    // ctx.fileTunnel, ctx.auth, ctx.installId, plugin RPC, typed events.
  },
};
```

## Config schema helpers

`createConfigSchema({ ... })` converts `plugin.json`-style field definitions
into a Zod object. Bounds (`min`/`max`) apply to `string`, `text`, `password`
and `number` fields and are applied before `.default()`/`.optional()`;
`select` accepts the declared `options` values (string or numeric) or `enum`
values. See the `ConfigFieldDef` type for the full shape.

## Licensing

`@catalyst/plugin-sdk/licensing` exports `activateLicense`,
`loadLicensedModule`, `defineLicensing` and `LicensingError`. Activation
requires an `https://` license server (plain `http://` is accepted only for
loopback hosts), refuses redirects (`redirect: 'error'`, `credentials: 'omit'`),
caps the cached activation at `manifest.licensing.cacheTtlHours` (default 168h)
and throws typed errors with stable `code`s (`NO_LICENSE_KEY`,
`INSECURE_URL`, `REDIRECT_BLOCKED`, `REJECTED`, `BAD_WRAP`, `BAD_RESPONSE`,
`UNREACHABLE`, …). See `LicensingErrorCode`.

## Manifest validation

`validatePluginManifest(data)` (also used by the CLI's `pack` command) checks
the same rules as the panel validator: name/version shapes, semver
`catalystVersion` ranges, `permissions`/`permissionDescriptions` pairing,
`userPermissions` limits (id regex, 64-char labels, 200-char descriptions,
`panel`/`server` scopes, at most 32 entries, no duplicates), entry blocks,
licensing URLs and TTL.
`CATALYST_MIN_VERSION` is the minimum panel version requirement written into
scaffolded templates.

## Frontend error boundary

`PluginErrorBoundary` reports render errors to `POST
/api/system-errors/report` (the panel's real route), logs a non-ok response
instead of swallowing it, and accepts `messages?: { title, genericMessage,
retry }` so hosts can localize the fallback copy, plus `reportUrl` /
`reportErrors` to retarget or disable reporting.

## Config fields and secrets

Declare secret settings as `type: 'password'` in `plugin.json` config. The host
then treats the field as **write-only for anyone who cannot write plugin config**:

- A caller holding `admin.write` (or `*`) reads the full runtime config, secret
  included — the panel's settings form needs it to show and edit the field.
- A caller holding only `admin.read` (the delegated read-only admin tier) gets
  `'********'` when a value is stored and `null` when it is not. It can show
  "a token is set" but never the value.
- Saving a config whose password field still holds `'********'` keeps the stored
  secret: the mask is never persisted over a real credential. Send a new value
  to replace the secret; send the mask (or omit the key) to leave it alone.
  Only password-typed fields get this treatment — other fields store the
  literal string.

`getConfig('mySecret')` inside your plugin always returns the real stored value;
the mask exists only on the HTTP surface. Do not ship a real credential as a
`password` field's `default` in `plugin.json` — put the default in the plugin
author's install docs and have the operator paste it in the settings form, since
the loader persists declared defaults as the initial stored value.

## Quick start (frontend)

```typescript
import { createFrontendPlugin, createPluginApi } from '@catalyst/plugin-sdk/frontend';
import { AdminTab } from './components';

const api = createPluginApi('my-plugin');

export default createFrontendPlugin({
  manifest: {
    name: 'my-plugin',
    version: '1.0.0',
    displayName: 'My Plugin',
    description: '…',
    author: 'You',
  },
  tabs: [
    { id: 'my-plugin', label: 'My Plugin', component: AdminTab, location: 'admin' },
  ],
  // Host slots: dashboard-widgets, server-header-stats, profile-connections
  components: [
    { slot: 'dashboard-widgets', component: MyWidget, order: 50 },
  ],
  onMount: () => console.log('frontend loaded'),
});
```

## CLI

The CLI lives in `packages/plugin-sdk/cli` (`@catalyst/plugin-sdk-cli`, bin
`catalyst-plugin`) and is not published. Build it, then run it from the repo:

```bash
pnpm --dir packages/plugin-sdk/cli run build

node packages/plugin-sdk/cli/dist/index.js create my-plugin --template fullstack
# templates: backend-only (default) | fullstack | minimal
node packages/plugin-sdk/cli/dist/index.js build
node packages/plugin-sdk/cli/dist/index.js test
node packages/plugin-sdk/cli/dist/index.js pack --out dist  # → <name>-<version>.catpkg.zip + .sha256
```

`create` only accepts the three templates above (`--template ../..` is
rejected), writes `catalystVersion` from `CATALYST_MIN_VERSION`, and scaffolds
a build that emits `backend/index.js` (the entry in `plugin.json`). `pack`
validates `plugin.json` with `validatePluginManifest` and refuses to produce an
archive whose `backend.entry`/`frontend.entry` is missing, outside
`backend/`/`frontend/`, or unbuilt — run `build` first. `test` propagates
`vitest`'s exit code and only treats "no runner"/"no test files" as a skip;
unknown flags are rejected.

Drop the plugin directory into `catalyst-plugins/` and restart the panel to load
it.

## Storage engines

`createTypedCollection` writes through one of two per-plugin engines: `legacy`
(the default, one JSON array per collection) or `"storageEngine": "dedicated"`
(one row per document). Filters and the `$set`/`$unset`/`$inc`/`$push`/`$pull`
operators behave identically on both — see
[catalyst-backend/src/plugins/storage/README.md](../../catalyst-backend/src/plugins/storage/README.md).

## Isolation

`"runtime": "isolated"` is **rejected at load time**. The backend refuses to
import a plugin that declares it, because worker-thread isolation cannot yet
proxy the full plugin context (`catalyst-backend/src/plugins/loader.ts`). Ship
plugins without a `runtime` field, or set `"runtime": "legacy"`.

A plugin with a `backend` entry is therefore **fully trusted code**: the panel
imports it into its own Node.js process, where it inherits the database
connection and the authentication secrets and can use any native API. The
capability grants an administrator approves at enable time are enforced by the
host at the plugin API boundary — they limit what the panel hands the plugin,
not what its code does. A plugin without a `backend` entry ships only a browser
bundle and loads no code into the panel process.

## Testing

```typescript
import { createTestPlugin } from '@catalyst/plugin-sdk/testing';

const harness = createTestPlugin(myPlugin, manifest, {
  greeting: { type: 'string', default: 'Hi' }, // schema objects are unwrapped
});
const ctx = await harness.load();
await harness.enable();
```

## Known host contracts

1. **Config** — `getConfig` returns plain values; admin UI still gets the schema via `configSchema`. `password` fields are masked (`'********'` / `null`) for `admin.read`-only callers — see [Config fields and secrets](#config-fields-and-secrets).
2. **Auth** — `request.user.userId` (use `context.getUserId`).
3. **Routes** — registered relative (`/hello`); host prefixes `/api/plugins/<name>/`.
4. **Cron** — re-register in `onEnable`; host stops + clears on disable.
5. **Frontend** — build-time `import.meta.glob`; plugins must be present when the panel frontend is built.
