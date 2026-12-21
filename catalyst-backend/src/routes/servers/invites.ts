import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../../db.js";
import { createAuditLog } from '../../middleware/audit.js';
import { nanoid } from 'nanoid';
import { ALL_SERVER_PERMISSIONS, DEFAULT_PERMISSION_PRESETS, INVITE_EXPIRY_DAYS, auth, canAccessServer, canManageSubusers, captureSystemError, getEffectiveServerPermissions, renderInviteEmail, revokeSftpTokensForUser, sendEmail } from './_helpers.js';
import { isMailConfigured } from '../../services/mailer.js';
import { forwardAuthHeaders } from '../auth.js';
import { localeForEmail } from '../../i18n/user-locale.js';
import { publishCacheInvalidate } from '../../lib/event-bus.js';
import { withRegistrationBypass } from '../../lib/registration-gate.js';
import { apiError } from "../../lib/http-error.js";
import { ErrorCodes } from "../../shared-types.js";
import { formatZodIssues, passwordSchema } from "../../lib/validation.js";

function invalidServerPermissions(permissions: string[]): string[] {
  return permissions.filter(
    (permission) => !(ALL_SERVER_PERMISSIONS as readonly string[]).includes(permission),
  );
}

export async function serverInvitesRoutes(app: FastifyInstance) {
  /**
   * Broadcast server_updated on all three scopes: admin SSE (pre-existing),
   * global SSE (delivery access-checks the payload's serverId, so the owner
   * and a just-granted subuser hear about it), and the server's own stream so
   * open viewers of that server refresh too.
   */
  const emitServerUpdated = (serverId: string, updatedBy: string, change: string, extra: Record<string, unknown> = {}) => {
    try {
      const wsGateway = (app as any).wsGateway;
      const event = {
        type: 'server_updated',
        serverId,
        updatedBy,
        change,
        ...extra,
        timestamp: new Date().toISOString(),
      };
      if (wsGateway?.pushToAdminSubscribers) wsGateway.pushToAdminSubscribers('server_updated', event);
      if (wsGateway?.pushToGlobalSubscribers) wsGateway.pushToGlobalSubscribers('server_updated', event);
      if (wsGateway?.routeToClients) {
        void wsGateway.routeToClients(serverId, event).catch(() => {});
      }
    } catch { /* WS push is best-effort */ }
  };

  app.get(
    "/:serverId/permissions",
    { schema: { summary: "View server permissions", description: "View server permissions.", tags: ["Invites"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "server.read" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      // Check if user has access - owner, admin.write/*, ServerAccess, or (node + node.update)
      if (!(await canAccessServer(userId, { id: serverId, ownerId: server.ownerId, nodeId: server.nodeId }, request.user, "server.read"))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      // Get all access entries for this server
      const permissions = await prisma.serverAccess.findMany({
        where: { serverId },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              username: true,
            },
          },
        },
      });

      return reply.send({ success: true, data: permissions, presets: DEFAULT_PERMISSION_PRESETS });
    }
  );

  // List pending server invites
  app.get(
    "/:serverId/invites",
    { schema: { summary: "Manage server invites", description: "Manage server invites.", tags: ["Invites"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "server.read" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        select: { id: true, ownerId: true, nodeId: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!(await canAccessServer(userId, server, request.user, "server.read"))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      // Raw invite tokens are visible only to callers holding server.share on
      // this server. Read-only viewers get metadata, and their query does not
      // retrieve the bearer token from the database at all.
      const canManage = await canManageSubusers(userId, server, request.user);
      const invites = await prisma.serverAccessInvite.findMany({
        where: { serverId, cancelledAt: null, acceptedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: "desc" },
        omit: { token: !canManage },
      });

      const data = invites.map(({ token, ...meta }) => (canManage ? { ...meta, token } : meta));

      return reply.send({ success: true, data });
    }
  );

  // Create invite
  app.post(
    "/:serverId/invites",
    { schema: { summary: "Manage server invites", description: "Manage server invites.", tags: ["Invites"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 201: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "server.share" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { email, permissions } = request.body as {
        email?: string;
        permissions?: string[];
      };

      if (!email || !permissions || permissions.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Email and permissions are required");
      }

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        select: { id: true, name: true, ownerId: true, nodeId: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      // Subuser management is owner-or-manage-path (admin, node manager) —
      // plain subusers cannot invite others.
      if (!(await canManageSubusers(userId, server, request.user))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      // Trim as well as lowercase: a stray space makes the invite email
      // permanently unmatchable against user.email.
      const normalizedEmail = email.trim().toLowerCase();
      const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } });
      if (existingUser) {
        const existingAccess = await prisma.serverAccess.findUnique({
          where: { userId_serverId: { userId: existingUser.id, serverId } },
        });
        if (existingAccess) {
          return apiError(reply, 409, ErrorCodes.SERVER_ACCESS_ALREADY_GRANTED, "User already has access");
        }
      }

      const token = nanoid(32);
      const expiresAt = new Date(Date.now() + INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
      const sanitizedPermissions = permissions.map((entry) => entry.trim()).filter(Boolean);
      if (sanitizedPermissions.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Permissions cannot be empty");
      }
      const invalidPermissions = invalidServerPermissions(sanitizedPermissions);
      if (invalidPermissions.length > 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Invalid server permissions: ${invalidPermissions.join(', ')}`, {
          params: { permissions: invalidPermissions.join(', ') },
        });
      }

      // Validate inviter has all permissions they're granting — measured
      // against their effective permissions on THIS server (owner/admin/
      // node managers hold the full set; session role perms alone would
      // wrongly deny node managers).
      const inviterPerms = await getEffectiveServerPermissions(userId, {
        id: server.id,
        ownerId: server.ownerId,
        nodeId: server.nodeId,
      }, request.user);
      const hasWildcard = inviterPerms.includes('*');
      if (!hasWildcard) {
        const cantGrant = sanitizedPermissions.filter(
          (p) => !inviterPerms.includes(p),
        );
        if (cantGrant.length > 0) {
          return apiError(reply, 403, ErrorCodes.SERVER_PERMISSIONS_NOT_GRANTABLE, `Cannot grant permissions you don't have: ${cantGrant.join(', ')}`, { params: { permissions: cantGrant.join(', ') } });
        }
      }

      const invite = await prisma.serverAccessInvite.create({
        omit: { token: false },
        data: {
          serverId,
          email: normalizedEmail,
          token,
          permissions: sanitizedPermissions,
          invitedByUserId: userId,
          expiresAt,
        },
      });

      const inviteUrl = `${process.env.FRONTEND_URL || "http://localhost:5173"}/invites/${token}`;
      // Only attempt delivery when SMTP is configured; otherwise the caller
      // receives the link and shares it directly (copy/paste modal).
      const mailConfigured = await isMailConfigured();
      let mailSent = false;
      if (mailConfigured) {
        try {
          const emailContent = await renderInviteEmail({
            serverName: server.name,
            inviteUrl,
            expiresAt,
            locale: await localeForEmail(normalizedEmail),
          });
          await sendEmail({
            to: normalizedEmail,
            subject: emailContent.subject,
            html: emailContent.html,
            text: emailContent.text,
          });
          mailSent = true;
        } catch (emailErr: any) {
          // Log but don't fail — the invite is already in the DB and the
          // link is returned to the caller as a fallback.
          captureSystemError({
            level: 'warn',
            component: 'ServerRoutes',
            message: `Failed to send invite email: ${emailErr?.message || String(emailErr)}`,
            stack: emailErr?.stack,
          }).catch(() => {});
          app.log.warn(emailErr, "Failed to send invite email");
        }
      }

      await createAuditLog(userId, {
        action: "server.invite",
        resource: "server",
        resourceId: serverId,
        request,
        details: { email: normalizedEmail, permissions: sanitizedPermissions },
      });

      emitServerUpdated(serverId, userId, 'invite_created', { nodeId: server.nodeId });

      return reply.status(201).send({
        success: true,
        data: invite,
        inviteUrl,
        mailSent,
        mailConfigured,
      });
    }
  );

  // Regenerate a pending invite's link (new token + fresh expiry) — for when
  // the original link was lost or SMTP was not configured at creation time.
  app.post(
    "/:serverId/invites/:inviteId/regenerate",
    { schema: { summary: "Regenerate an invite", description: "Regenerate an invite.", tags: ["Invites"], params: { type: "object", required: ['serverId', 'inviteId'], properties: { serverId: { type: "string" }, inviteId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "server.share" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, inviteId } = request.params as {
        serverId: string;
        inviteId: string;
      };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        select: { id: true, name: true, ownerId: true, nodeId: true },
      });
      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }
      if (!(await canManageSubusers(userId, server, request.user))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      const invite = await prisma.serverAccessInvite.findFirst({
        where: { id: inviteId, serverId },
      });
      if (!invite) {
        return apiError(reply, 404, ErrorCodes.INVITE_NOT_FOUND, "Invite not found");
      }
      if (invite.acceptedAt || invite.cancelledAt) {
        return apiError(reply, 409, ErrorCodes.INVITE_NOT_PENDING, "Only pending invites can be regenerated");
      }

      const token = nanoid(32);
      const expiresAt = new Date(Date.now() + INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
      const updated = await prisma.serverAccessInvite.update({
        where: { id: invite.id },
        omit: { token: false },
        data: { token, expiresAt },
      });

      const inviteUrl = `${process.env.FRONTEND_URL || "http://localhost:5173"}/invites/${token}`;
      const mailConfigured = await isMailConfigured();
      let mailSent = false;
      if (mailConfigured) {
        try {
          const emailContent = await renderInviteEmail({
            serverName: server.name,
            inviteUrl,
            expiresAt,
            locale: await localeForEmail(updated.email),
          });
          await sendEmail({
            to: updated.email,
            subject: emailContent.subject,
            html: emailContent.html,
            text: emailContent.text,
          });
          mailSent = true;
        } catch (emailErr: any) {
          app.log.warn(emailErr, "Failed to send regenerated invite email");
        }
      }

      await createAuditLog(userId, {
        request,
        action: "server.invite.regenerate",
        resource: "server",
        resourceId: serverId,
        details: { email: updated.email, inviteId: updated.id },
      });

      // Sibling of invite create: the token changed, so stale viewers must
      // refetch the pending-invite list (was emitting nothing).
      emitServerUpdated(serverId, userId, 'invite_regenerated', { nodeId: server.nodeId });

      return reply.send({
        success: true,
        data: updated,
        inviteUrl,
        mailSent,
        mailConfigured,
      });
    }
  );

  // Cancel invite
  app.delete(
    "/:serverId/invites/:inviteId",
    { schema: { summary: "Manage server invites", description: "Manage server invites.", tags: ["Invites"], params: { type: "object", required: ['serverId', 'inviteId'], properties: { serverId: { type: "string" }, inviteId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "server.share" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, inviteId } = request.params as { serverId: string; inviteId: string };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        select: { id: true, ownerId: true, nodeId: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!(await canManageSubusers(userId, server, request.user))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      const invite = await prisma.serverAccessInvite.findFirst({
        where: { id: inviteId, serverId },
      });

      if (!invite) {
        return apiError(reply, 404, ErrorCodes.INVITE_NOT_FOUND, "Invite not found");
      }

      await prisma.serverAccessInvite.update({
        where: { id: inviteId },
        data: { cancelledAt: new Date() },
      });

      await createAuditLog(userId, {
        action: "server.invite.cancel",
        resource: "server",
        resourceId: serverId,
        request,
        details: { email: invite.email },
      });

      emitServerUpdated(serverId, userId, 'invite_cancelled', { nodeId: server.nodeId });

      return reply.send({ success: true });
    }
  );

  const acceptInviteForUser = async (args: {
    userId: string;
    token: string;
    reply: FastifyReply;
    invite?: { id: string; serverId: string; email: string; permissions: string[]; invitedByUserId: string; cancelledAt?: Date | null; acceptedAt?: Date | null; expiresAt: Date };
  }) => {
    const invite =
      args.invite ??
      (await prisma.serverAccessInvite.findUnique({ where: { token: args.token } }));
    if (!invite) {
      apiError(args.reply, 404, ErrorCodes.INVITE_NOT_FOUND, "Invite not found");
      return null;
    }

    if (invite.cancelledAt || invite.acceptedAt) {
      apiError(args.reply, 409, ErrorCodes.INVITE_NOT_ACTIVE, "Invite no longer active");
      return null;
    }

    if (invite.expiresAt <= new Date()) {
      apiError(args.reply, 410, ErrorCodes.INVITE_EXPIRED, "Invite expired");
      return null;
    }

    const user = await prisma.user.findUnique({ where: { id: args.userId } });
    if (!user || user.email.toLowerCase() !== invite.email.toLowerCase()) {
      apiError(args.reply, 403, ErrorCodes.INVITE_NOT_VALID_FOR_ACCOUNT, "Invite not valid for this account", {
        params: { email: invite.email },
      });
      return null;
    }

    await prisma.$transaction(async (tx) => {
      await tx.serverAccess.upsert({
        where: { userId_serverId: { userId: args.userId, serverId: invite.serverId } },
        create: {
          userId: args.userId,
          serverId: invite.serverId,
          permissions: invite.permissions,
          grantedById: invite.invitedByUserId,
          systemOwnerGrant: false,
        },
        update: {
          permissions: invite.permissions,
          grantedById: invite.invitedByUserId,
          systemOwnerGrant: false,
        },
      });
      await tx.serverAccessInvite.update({
        where: { id: invite.id },
        data: { acceptedAt: new Date() },
      });
    }, { maxWait: 10_000, timeout: 60_000 });

    // The new subuser should receive live console/stream data immediately,
    // not after the 30s gateway access cache expires.
    try { app.wsGateway?.invalidateServerAccess?.(invite.serverId); } catch { /* ignore */ }
    try { publishCacheInvalidate('server-access', { serverId: invite.serverId }); } catch { /* degraded */ }

    await createAuditLog(args.userId, {
      action: "server.invite.accept",
      resource: "server",
      resourceId: invite.serverId,
      details: {
        email: invite.email,
        permissions: invite.permissions,
        inviteId: invite.id,
      },
    });

    const inviteServer = await prisma.server.findUnique({
      where: { id: invite.serverId },
      select: { nodeId: true },
    });
    emitServerUpdated(invite.serverId, args.userId, 'invite_accepted', { nodeId: inviteServer?.nodeId });

    return invite;
  };

  // Accept invite (authenticated)
  app.post(
    "/invites/accept",
    { schema: { summary: "Accept a server invite", description: "Accept a server invite.", tags: ["Invites"], response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { keyScopeExemptReason: 'invite acceptance is gated by the bearer invite token itself, not a permission' }},
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;
      const { token } = request.body as { token?: string };

      if (!token) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing token");
      }

      const invite = await acceptInviteForUser({ userId, token, reply });
      if (!invite) {
        return reply;
      }

      return reply.send({ success: true });
    }
  );

  // Accept invite + register
  app.post(
    "/invites/register",
    { schema: { summary: "Accept an invite and register an account", description: "Accept an invite and register an account.", tags: ["Invites"], response: { 200: { type: "object", additionalProperties: true } } },  config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { token, username, password } = request.body as {
        token?: string;
        username?: string;
        password?: string;
      };

      if (!token || !username || !password) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing token, username, or password");
      }

      const passwordCheck = passwordSchema.safeParse(password);
      if (!passwordCheck.success) {
        return apiError(
          reply,
          400,
          ErrorCodes.VALIDATION_ERROR,
          passwordCheck.error.issues[0]?.message || "Password does not meet the security policy",
          { details: formatZodIssues(passwordCheck.error.issues) },
        );
      }

      const invite = await prisma.serverAccessInvite.findUnique({ where: { token } });
      if (!invite) {
        return apiError(reply, 404, ErrorCodes.INVITE_NOT_FOUND, "Invite not found");
      }

      if (invite.cancelledAt || invite.acceptedAt) {
        return apiError(reply, 409, ErrorCodes.INVITE_NOT_ACTIVE, "Invite no longer active");
      }

      if (invite.expiresAt <= new Date()) {
        return apiError(reply, 410, ErrorCodes.INVITE_EXPIRED, "Invite expired");
      }

      // Split the old combined check so the client can route each conflict:
      // an existing account for the invited email means "sign in instead",
      // while a taken username just needs a different username.
      const existingByEmail = await prisma.user.findUnique({
        where: { email: invite.email },
      });
      if (existingByEmail) {
        return apiError(reply, 409, ErrorCodes.INVITE_EMAIL_HAS_ACCOUNT, "An account already exists for the invited email. Sign in to accept the invite.");
      }

      const existingByUsername = await prisma.user.findUnique({
        where: { username },
      });
      if (existingByUsername) {
        return apiError(reply, 409, ErrorCodes.CONFLICT, "Username already in use");
      }

      // Better-auth throws APIError (4xx) on races the pre-checks above
      // missed; surface it as a 4xx instead of an unhandled 500.
      let signUpResponse;
      try {
        signUpResponse = await withRegistrationBypass(() =>
          auth.api.signUpEmail({
            headers: new Headers({
              origin: request.headers.origin || request.headers.host || "http://localhost:3000",
            }),
            body: {
              email: invite.email,
              password,
              name: username,
              username,
            } as any,
            returnHeaders: true,
          }),
        );
      } catch (err: any) {
        const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 400;
        return apiError(reply, status, ErrorCodes.REGISTRATION_FAILED, err?.message || "Registration failed");
      }

      const signUpUser =
        "headers" in signUpResponse && signUpResponse.response
          ? signUpResponse.response.user
          : (signUpResponse as any)?.user;
      if (!signUpUser) {
        return apiError(reply, 400, ErrorCodes.REGISTRATION_FAILED, "Registration failed");
      }

      // The invite was delivered to this address, so its token proves ownership.
      await prisma.user.update({
        where: { id: signUpUser.id },
        data: { emailVerified: true },
      });

      const accepted = await acceptInviteForUser({ userId: signUpUser.id, token, reply, invite });
      if (!accepted) {
        return reply;
      }

      // Mirror the admin user-create broadcast (routes/admin.ts) so admin
      // user lists refresh for invite-based self-registrations too.
      const createdUser = await prisma.user.findUnique({
        where: { id: signUpUser.id },
        select: {
          id: true,
          email: true,
          username: true,
          createdAt: true,
          updatedAt: true,
          roles: { select: { id: true, name: true } },
        },
      });
      const wsGatewayUserCreated = (app as any).wsGateway;
      if (createdUser && wsGatewayUserCreated?.pushToAdminSubscribers) {
        wsGatewayUserCreated.pushToAdminSubscribers('user_created', {
          type: 'user_created',
          user: createdUser,
          timestamp: new Date().toISOString(),
        });
      }

      const roles = await prisma.role.findMany({
        where: { users: { some: { id: signUpUser.id } } },
        select: { permissions: true },
      });
      const permissions = roles.flatMap((role) => role.permissions);

      // Forward better-auth's session cookies exactly like the /api/auth
      // routes (forwardAuthHeaders): without set-cookie the invitee's browser
      // never receives the session this response reports, and the post-register
      // navigation 401-bounces back to /login.
      const tokenValue = forwardAuthHeaders(signUpResponse, reply);

      // Better-auth may skip auto sign-in before the verified flag is set,
      // so no session exists yet — the client must not fake one.
      const mailConfigured = await isMailConfigured();

      return reply.send({
        success: true,
        data: {
          userId: signUpUser.id,
          email: signUpUser.email,
          username: signUpUser.username ?? username,
          permissions,
          token: tokenValue ?? null,
          emailVerificationRequired: false,
          mailConfigured,
        },
      });
    }
  );

  // Invite preview (for invite signup flow)
  app.get(
    "/invites/:token",
    { schema: { summary: "Manage server invites", description: "Manage server invites.", tags: ["Invites"], params: { type: "object", required: ['token'], properties: { token: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { token } = request.params as { token: string };
      if (!token) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing token");
      }

      const invite = await prisma.serverAccessInvite.findUnique({
        where: { token },
        include: {
          server: { select: { name: true } },
        },
      });

      if (!invite) {
        return apiError(reply, 404, ErrorCodes.INVITE_NOT_FOUND, "Invite not found");
      }

      if (invite.cancelledAt || invite.acceptedAt) {
        return apiError(reply, 409, ErrorCodes.INVITE_NOT_ACTIVE, "Invite no longer active");
      }

      if (invite.expiresAt <= new Date()) {
        return apiError(reply, 410, ErrorCodes.INVITE_EXPIRED, "Invite expired");
      }

      // Whether the invited email already has an account decides the
      // sign-out flow the invitee sees: sign in vs create an account.
      const invitedAccount = await prisma.user.findUnique({
        where: { email: invite.email },
        select: { id: true },
      });

      return reply.send({
        success: true,
        data: {
          email: invite.email,
          hasAccount: Boolean(invitedAccount),
          serverName: invite.server.name,
          permissions: invite.permissions,
          expiresAt: invite.expiresAt,
        },
      });
    }
  );

  // Add or update server access
  app.post(
    "/:serverId/access",
    { schema: { summary: "Manage server access", description: "Manage server access.", tags: ["Invites"], params: { type: "object", required: ['serverId'], properties: { serverId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "server.share" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId } = request.params as { serverId: string };
      const userId = request.user.userId;
      const { targetUserId, permissions } = request.body as {
        targetUserId?: string;
        permissions?: string[];
      };

      if (!targetUserId || !permissions || permissions.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "targetUserId and permissions are required");
      }

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        select: { id: true, ownerId: true, nodeId: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!(await canManageSubusers(userId, server, request.user))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      if (targetUserId === server.ownerId) {
        return apiError(reply, 409, ErrorCodes.SERVER_OWNER_ACCESS_PROTECTED, "Owner permissions cannot be edited");
      }

      const targetUser = await prisma.user.findUnique({ where: { id: targetUserId } });
      if (!targetUser) {
        return apiError(reply, 404, ErrorCodes.USER_NOT_FOUND, "User not found");
      }

      const sanitizedPermissions = permissions.map((entry) => entry.trim()).filter(Boolean);
      if (sanitizedPermissions.length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Permissions cannot be empty");
      }
      const invalidPermissions = invalidServerPermissions(sanitizedPermissions);
      if (invalidPermissions.length > 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, `Invalid server permissions: ${invalidPermissions.join(', ')}`, {
          params: { permissions: invalidPermissions.join(', ') },
        });
      }

      // Additions, removals and narrowing all require coverage on this server.
      // The actor-aware effective set includes the API-key ceiling.
      const existingAccess = await prisma.serverAccess.findUnique({
        where: { userId_serverId: { userId: targetUserId, serverId } },
      });
      const permissionsToCover = [...new Set([
        ...sanitizedPermissions,
        ...(existingAccess?.permissions ?? []),
      ])];
      const requesterPerms = await getEffectiveServerPermissions(userId, {
        id: server.id,
        ownerId: server.ownerId,
        nodeId: server.nodeId,
      }, request.user);
      const hasWildcard = requesterPerms.includes('*');
      if (!hasWildcard) {
        const cantGrant = permissionsToCover.filter(
          (p) => !requesterPerms.includes(p),
        );
        if (cantGrant.length > 0) {
          return apiError(reply, 403, ErrorCodes.SERVER_PERMISSIONS_NOT_GRANTABLE, `Cannot grant permissions you don't have: ${cantGrant.join(', ')}`, { params: { permissions: cantGrant.join(', ') } });
        }
      }

      const access = await prisma.serverAccess.upsert({
        where: { userId_serverId: { userId: targetUserId, serverId } },
        create: {
          userId: targetUserId,
          serverId,
          permissions: sanitizedPermissions,
          grantedById: userId,
          systemOwnerGrant: false,
        },
        update: {
          permissions: sanitizedPermissions,
          grantedById: userId,
          systemOwnerGrant: false,
        },
      });
      // Permission changes must end open SFTP sessions, not only row deletion.
      await revokeSftpTokensForUser(targetUserId, serverId);
      try { (app as any).wsGateway?.invalidateServerAccess?.(serverId); } catch { /* ignore */ }
      try { publishCacheInvalidate('server-access', { serverId }); } catch { /* degraded */ }

      await createAuditLog(userId, {
        action: "server.access.update",
        resource: "server",
        resourceId: serverId,
        request,
        details: { targetUserId, permissions: sanitizedPermissions },
      });

      reply.send({ success: true, data: access });

      // Broadcast server_updated event (access change). Global + per-server
      // delivery reach the affected subuser directly — admin-only pushed left
      // their permission view ≥5 min stale.
      emitServerUpdated(serverId, userId, 'access_updated', { targetUserId, nodeId: server.nodeId });

      return reply;
    }
  );

  // Remove server access
  app.delete(
    "/:serverId/access/:targetUserId",
    { schema: { summary: "Manage server access", description: "Manage server access.", tags: ["Invites"], params: { type: "object", required: ['serverId', 'targetUserId'], properties: { serverId: { type: "string" }, targetUserId: { type: "string" } } }, response: { 200: { type: "object", additionalProperties: true } } },  onRequest: [app.authenticate], config: { requiredPermission: "server.share" } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { serverId, targetUserId } = request.params as {
        serverId: string;
        targetUserId: string;
      };
      const userId = request.user.userId;

      const server = await prisma.server.findUnique({
        where: { id: serverId },
        select: { id: true, ownerId: true, nodeId: true },
      });

      if (!server) {
        return apiError(reply, 404, ErrorCodes.SERVER_NOT_FOUND, "Server not found");
      }

      if (!(await canManageSubusers(userId, server, request.user))) {
        return apiError(reply, 403, ErrorCodes.PERMISSION_DENIED, "Forbidden");
      }

      if (targetUserId === server.ownerId) {
        return apiError(reply, 409, ErrorCodes.SERVER_OWNER_ACCESS_PROTECTED, "Owner access cannot be removed");
      }

      const existingAccess = await prisma.serverAccess.findUnique({
        where: { userId_serverId: { userId: targetUserId, serverId } },
      });
      const requesterPerms = await getEffectiveServerPermissions(userId, {
        id: server.id,
        ownerId: server.ownerId,
        nodeId: server.nodeId,
      }, request.user);
      const cantRemove = (existingAccess?.permissions ?? []).filter(
        (permission) => !requesterPerms.includes(permission),
      );
      if (cantRemove.length > 0) {
        return apiError(reply, 403, ErrorCodes.SERVER_PERMISSIONS_NOT_GRANTABLE, `Cannot remove permissions you don't have: ${cantRemove.join(', ')}`, { params: { permissions: cantRemove.join(', ') } });
      }

      await prisma.serverAccess.delete({
        where: { userId_serverId: { userId: targetUserId, serverId } },
      });

      // Instantly revoke SFTP tokens for the removed user on this server
      await revokeSftpTokensForUser(targetUserId, serverId);
      try { (app as any).wsGateway?.invalidateServerAccess?.(serverId); } catch { /* ignore */ }
      try { publishCacheInvalidate('server-access', { serverId }); } catch { /* degraded */ }

      await createAuditLog(userId, {
        action: "server.access.remove",
        resource: "server",
        resourceId: serverId,
        request,
        details: { targetUserId },
      });

      reply.send({ success: true });

      // Broadcast server_updated event (access removed) — same scope widening
      // as the grant above so the revoked user stops seeing a live surface.
      emitServerUpdated(serverId, userId, 'access_removed', { targetUserId, nodeId: server.nodeId });

      return reply;
    }
  );

  // List server databases
}
