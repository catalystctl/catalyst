/**
 * Type-level contract between the published SDK types and the panel's host
 * interfaces (`catalyst-backend/src/plugins/types.ts`). Type-only imports — no
 * backend runtime (Prisma/pino) is loaded. If either side drifts (e.g. the
 * host drops `installId` or the SDK loses a capability), `typecheck` fails.
 */
import { describe, expect, it } from 'vitest';
import type {
  PluginBackendContext as SdkContext,
  PluginManifest as SdkManifest,
} from '../types.js';
import type {
  PluginBackendContext as HostContext,
  PluginManifest as HostManifest,
} from '../../../../catalyst-backend/src/plugins/types.js';

// Every host context must be usable wherever the SDK context is expected.
const sdkContextAcceptsHost: (host: HostContext) => SdkContext = (host) => host;

// `loadLicensedModule(ctx)` consumes this runtime slice; a host context must
// be assignable to it without casts (installId + manifest.licensing present).
type LicensingRuntimeSlice = import('../licensing.js').PluginRuntimeContext;
const licensingAcceptsHostContext: (host: SdkContext) => LicensingRuntimeSlice = (host) => host;

// Every host manifest must satisfy the SDK manifest (the SDK may declare
// extra optional fields, never fewer).
const sdkManifestAcceptsHost: (host: HostManifest) => SdkManifest = (host) => host;

// Capabilities the SDK promises the host provides.
const installIdIsString: (ctx: SdkContext) => string = (ctx) => ctx.installId;
const typedContextKeepsAuth: (ctx: SdkContext) => ((req: any, ...perm: string[]) => boolean) | undefined = (ctx) =>
  ctx.hasPermission;

describe('SDK ↔ host type contract', () => {
  it('pins the host surfaces used by plugin authors', () => {
    expect(sdkContextAcceptsHost).toBeTypeOf('function');
    expect(sdkManifestAcceptsHost).toBeTypeOf('function');
    expect(licensingAcceptsHostContext).toBeTypeOf('function');
    expect(installIdIsString).toBeTypeOf('function');
    expect(typedContextKeepsAuth).toBeTypeOf('function');
  });
});
