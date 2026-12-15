import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { getModManagerSettings } from "../services/mailer.js";
import { serialize } from "../utils/serialize.js";

/**
 * Reports which provider API keys are configured — booleans only, never key values.
 *
 * The plugin/mod-manager tabs use this to hide providers whose required key is
 * missing (Modrinth, CurseForge); selecting those would only produce 409
 * "API key not configured" errors. Every authenticated user can read this:
 * subusers with server access see the same tabs and must not need admin.read.
 */
export async function providerKeyRoutes(app: FastifyInstance) {
  app.get(
    "/status",
    { schema: { summary: "Get configured provider-key status", tags: ["Provider keys"], response: { 200: { type: "object", properties: { success: { type: "boolean" }, data: { type: "object", properties: { modrinth: { type: "boolean" }, curseforge: { type: "boolean" } } } } } } }, onRequest: [app.authenticate], config: { keyScopeExemptReason: 'mod-provider key status booleans for server-detail tabs; any authenticated user by design' }},
    async (_request: FastifyRequest, reply: FastifyReply) => {
      const settings = await getModManagerSettings();
      return reply.send(
        serialize({
          success: true,
          data: {
            modrinth: Boolean(settings.modrinthApiKey),
            curseforge: Boolean(settings.curseforgeApiKey),
          },
        }),
      );
    }
  );
}
