import { prisma } from '../db.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { buildPaginationMeta } from "../lib/pagination.js";
import { assertInvariantHoldersRemain, invariantHolderCounts, RbacGuardError } from '../lib/rbac/guards.js';
import { flattenPrincipalForLegacy } from '../lib/rbac/principal.js';
import { resolvePrincipal } from '../lib/rbac/resolver.js';
import type { Principal } from '../lib/rbac/types.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from 'zod';

import { getAuth } from '../auth.js';
import { runInternalSignIn } from '../lib/auth-call-context.js';
import { authHeadersFromRequest } from '../lib/auth-forward-headers.js';
import { captureSystemError } from "../services/error-logger.js";
import { logAuthAttempt } from "../middleware/audit.js";
import { serialize } from '../utils/serialize.js';
import { revokeSftpTokensForUser } from '../services/sftp-token-manager.js';
import { publishCacheInvalidate } from '../lib/event-bus.js';
import {
  bruteForceProtection,
  handleFailedLogin,
  handleSuccessfulLogin,
  recordIpAttempt,
} from "../middleware/brute-force.js";
import { SimpleCache } from "../lib/cache.js";
import { onCacheInvalidate } from "../lib/cache-bus.js";
import { invalidateAuthSessionCache } from "../lib/auth-session-cache.js";
import {
  userRegistrationSchema,
  userLoginSchema,
  formatZodIssues,
} from "../lib/validation.js";
import { apiError } from "../lib/http-error.js";
import { isFairMode } from '../config.js';
import { ErrorCodes } from "../shared-types.js";
import { isSupportedLocale, SUPPORTED_LOCALES } from "../i18n/locales.js";

// Pre-serialized GET /api/auth/me responses, 5s TTL. The /me handler runs
// one user+roles query per request and is the panel's session bootstrap call.
// Entries are separated by API key and permission shape so a scoped key can
// never receive its owner's session projection. Profile edits, role changes,
// bans and sign-outs already broadcast on the subscribed channels (the profile
// PATCHes below also flush the session cache explicitly); the TTL is a
// staleness backstop only.
const meCache = new SimpleCache<string, string>(5_000, 500);
onCacheInvalidate('auth-session', () => meCache.clear());
onCacheInvalidate('permissions', () => meCache.clear());
onCacheInvalidate('admin-user', () => meCache.clear());

// Helper to forward response headers (set-auth-token, set-cookie) from better-auth to Fastify reply.
// Must use getSetCookie() when available because Headers.get("set-cookie")
// returns a comma-separated string which browsers cannot parse.
// Exported for the invite self-registration route, which must hand the new
// session to the invitee's browser the same way the auth routes do.
export function forwardAuthHeaders(response: any, reply: FastifyReply) {
  const headers = "headers" in response ? response.headers : null;

  const tokenHeader = headers?.get?.("set-auth-token") ?? null;
  if (tokenHeader) {
    reply.header("set-auth-token", tokenHeader);
    reply.header("Access-Control-Expose-Headers", "set-auth-token");
  }

  if (!headers) return tokenHeader;

  const rawSetCookie =
    typeof (headers as any).getSetCookie === "function"
      ? (headers as any).getSetCookie()
      : headers.get?.("set-cookie");

  if (!rawSetCookie) return tokenHeader;

  const cookies: string[] = Array.isArray(rawSetCookie)
    ? rawSetCookie
    : [rawSetCookie];

  for (const cookie of cookies) {
    reply.header("set-cookie", cookie);
  }

  return tokenHeader;
}

// Extract the data payload from a better-auth response (handles both wrapped and unwrapped)
function extractResponseData(response: any) {
  return "headers" in response && response.response ? response.response : response;
}

export async function authRoutes(app: FastifyInstance) {

  const loadUserPermissions = async (
    userId: string,
    apiKeyId: string | null = null,
    attachedPrincipal?: Principal,
  ) => {
    const principal = attachedPrincipal ?? await resolvePrincipal({
      userId,
      apiKeyId,
      bypassCache: true,
    });
    // Only panel and all-target grants belong in this compatibility array.
    // Targeted grants remain available through the effective-access API.
    return flattenPrincipalForLegacy(principal);
  };

  // Helper to get the request headers in the format better-auth expects
  // (attaches Fastify's trustProxy-aware client IP under the trusted header).
  const getHeaders = (request: FastifyRequest) =>
    authHeadersFromRequest(request);

  // ── Register ─────────────────────────────────────────────────────────
  // Per-route cap so enumeration/creation abuse is bounded even though the
  // global limiter is per-process. DB lockout remains the enforcement SoT.
  app.post(
    "/register",
    { schema: { summary: "Register a user account", tags: ["Auth"], body: { type: "object", required: ["email", "username", "password"], properties: { email: { type: "string", format: "email" }, username: { type: "string", minLength: 2, maxLength: 32 }, password: { type: "string", minLength: 8 } }, additionalProperties: false }, response: { 200: { type: "object", additionalProperties: true }, 400: { type: "object", additionalProperties: true }, 403: { type: "object", additionalProperties: true } } }, config: { rateLimit: { max: 20, timeWindow: '15 minutes' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      // Validate all registration fields using the pre-built schema
      const regValidation = userRegistrationSchema.safeParse(request.body);
      if (!regValidation.success) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Validation failed', {
          details: formatZodIssues(regValidation.error.issues),
        });
      }
      const { email, username, password } = regValidation.data;

      try {
        // Gate open self-registration (env REGISTRATION_ENABLED overrides DB security setting).
        const security = await (await import('../services/mailer.js')).getSecuritySettings();
        if (!security.registrationEnabled) {
          return reply.status(403).send({
            error: 'Registration is disabled. Contact an administrator for an invite.',
            code: 'REGISTRATION_DISABLED',
          });
        }

        const response = await getAuth().api.signUpEmail({
          headers: getHeaders(request),
          body: { email, password, name: username, username } as any,
          returnHeaders: true,
        });

        const data = extractResponseData(response);
        const user = data?.user;
        if (!user) {
          return apiError(reply, 400, ErrorCodes.AUTH_REGISTRATION_FAILED, "Registration failed");
        }

        const tokenHeader = forwardAuthHeaders(response, reply);
        const permissions = await loadUserPermissions(user.id);

        // Fetch role + profile fields from DB (same rationale as login).
        const profile = await prisma.user.findUnique({
          where: { id: user.id },
          select: {
            name: true, firstName: true, lastName: true, image: true,
            createdAt: true, updatedAt: true,
            roles: { select: { id: true, name: true } },
          },
        });

        // P1-30: notify admins about the self-registered user (best-effort,
        // same payload shape as the admin.ts user_created broadcast).
        try {
          const wsGateway = (app as any).wsGateway;
          if (wsGateway?.pushToAdminSubscribers && profile) {
            wsGateway.pushToAdminSubscribers('user_created', {
              type: 'user_created',
              user: {
                id: user.id,
                email: user.email,
                username: user.username ?? username,
                createdAt: profile.createdAt,
                updatedAt: profile.updatedAt,
                roles: profile.roles,
              },
              createdBy: user.id,
              timestamp: new Date().toISOString(),
            });
          }
        } catch { /* best-effort */ }

        // Send welcome email (non-blocking)
        try {
          const { sendEmail } = await import('../services/mailer.js');
          const { renderWelcomeEmail } = await import('../i18n/emails.js');
          const { localeForEmail } = await import('../i18n/user-locale.js');
          const rawPanelName = (await import('../db.js').then(m => m.prisma.themeSettings.findUnique({ where: { id: 'default' } })))?.panelName || process.env.APP_NAME || 'Catalyst';
          await sendEmail({
            to: email,
            ...renderWelcomeEmail({
              locale: await localeForEmail(email),
              panelName: rawPanelName,
              username,
            }),
          });
        } catch (emailErr: any) {
          // Log but don't fail registration
          captureSystemError({
            level: 'warn',
            component: 'AuthRoutes',
            message: `Failed to send welcome email: ${emailErr?.message || String(emailErr)}`,
            stack: emailErr?.stack,
            metadata: { emailError: emailErr?.message || String(emailErr) },
          }).catch(() => {});
          console.error('Failed to send welcome email:', emailErr);
        }

        return reply.send({
          success: true,
          data: {
            userId: user.id,
            email: user.email,
            username: user.username ?? username,
            name: profile?.name ?? null,
            firstName: profile?.firstName ?? null,
            lastName: profile?.lastName ?? null,
            image: profile?.image ?? null,
            role: profile?.roles[0]?.name || 'user',
            permissions,
            token: tokenHeader ?? null,
          },
        });
      } catch (err: any) {
        const isDuplicate = err?.code === 'P2002' || (err?.message || '').includes('Unique constraint') || (err?.message || '').includes('already exists');
        if (isDuplicate) {
          await new Promise((r) => setTimeout(r, 100 + Math.floor(Math.random() * 150)));
          return apiError(reply, 400, ErrorCodes.AUTH_REGISTRATION_FAILED, 'Registration failed');
        }
        throw err;
      }
    }
  );

  // ── Login ────────────────────────────────────────────────────────────
  // Per-route cap; DB-backed brute-force lockout remains the enforcement SoT.
  app.post(
    "/login",
    { schema: { summary: "Sign in", tags: ["Auth"], body: { type: "object", required: ["email", "password"], properties: { email: { type: "string", format: "email" }, password: { type: "string" } }, additionalProperties: false }, response: { 200: { type: "object", additionalProperties: true }, 400: { type: "object", additionalProperties: true }, 401: { type: "object", additionalProperties: true }, 429: { type: "object", additionalProperties: true } } }, config: { rateLimit: { max: () => (isFairMode() ? 1_000_000 : 30), timeWindow: '15 minutes' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      // Validate login fields using the pre-built schema
      const loginValidation = userLoginSchema.safeParse(request.body);
      if (!loginValidation.success) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Validation failed', {
          details: formatZodIssues(loginValidation.error.issues),
        });
      }
      const { email, password } = loginValidation.data;
      const normalizedEmail = email;

      // Always check brute-force protection before any user lookup to prevent
      // email enumeration via timing differences and to rate-limit unknown emails.
      try {
        await bruteForceProtection(prisma, normalizedEmail, request);
      } catch (bfErr: any) {
        return apiError(reply, 429, ErrorCodes.RATE_LIMITED, "Too many requests");
      }

      // Resolve the actual email (case-insensitive lookup)
      const userRecord = await prisma.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: "insensitive" } },
      });

      if (!userRecord) {
        await recordIpAttempt(prisma, request);
        await logAuthAttempt(normalizedEmail, false, request.ip, request.headers["user-agent"]);
        await new Promise((r) => setTimeout(r, 150 + Math.floor(Math.random() * 150)));
        return apiError(reply, 401, ErrorCodes.AUTH_INVALID_CREDENTIALS, "Invalid credentials");
      }

      // Reject banned or locked accounts before password verification
      if (userRecord.banned) {
        await logAuthAttempt(normalizedEmail, false, request.ip, request.headers["user-agent"]);
        return reply.status(403).send({ error: "Account is banned", code: "ACCOUNT_BANNED" });
      }
      if (userRecord.lockedUntil && new Date(userRecord.lockedUntil) > new Date()) {
        await logAuthAttempt(normalizedEmail, false, request.ip, request.headers["user-agent"]);
        return reply.status(403).send({ error: "Account is locked", code: "ACCOUNT_LOCKED" });
      }

      try {

        const response = await runInternalSignIn(() =>
          getAuth().api.signInEmail({
            headers: getHeaders(request),
            body: {
              email: userRecord.email,
              password,
              rememberMe: loginValidation.data.rememberMe,
            },
            returnHeaders: true,
          }),
        );

        const data = extractResponseData(response);

        // 2FA redirect
        if (data?.twoFactorRedirect) {
          await logAuthAttempt(normalizedEmail, true, request.ip, request.headers["user-agent"]);
          const tokenHeader = forwardAuthHeaders(response, reply);
          return reply.status(202).send({
            success: false,
            data: { twoFactorRequired: true, token: tokenHeader ?? null },
          });
        }

        const user = data?.user;
        if (!user) {
          const errorCode = data?.code || data?.error?.code;
          if (errorCode === "PASSKEY_REQUIRED") {
            return reply.status(403).send({ error: "Passkey required", code: "PASSKEY_REQUIRED" });
          }
          if (errorCode === "EMAIL_VERIFICATION_REQUIRED") {
            await logAuthAttempt(normalizedEmail, false, request.ip, request.headers["user-agent"]);
            return reply.status(403).send({
              error: "Email verification required. Please check your inbox.",
              code: "EMAIL_VERIFICATION_REQUIRED",
            });
          }
          throw new Error(data?.error?.message || data?.error || "Invalid credentials");
        }

        // Handle successful login - reset failed attempts
        await handleSuccessfulLogin(prisma, user.id);
        await logAuthAttempt(normalizedEmail, true, request.ip, request.headers["user-agent"]);

        const tokenHeader = forwardAuthHeaders(response, reply);
        const permissions = await loadUserPermissions(user.id);

        // Fetch role + profile fields from DB.  better-auth's signInEmail
        // response only includes fields it manages (id, email, username, …);
        // custom Prisma fields like firstName, lastName, image, and the
        // role (from the roles table) are NOT included.
        const profile = await prisma.user.findUnique({
          where: { id: user.id },
          select: {
            name: true, firstName: true, lastName: true, image: true,
            roles: { select: { name: true } },
          },
        });

        return reply.send({
          success: true,
          data: {
            userId: user.id,
            email: user.email,
            username: user.username ?? userRecord.username,
            name: profile?.name ?? null,
            firstName: profile?.firstName ?? null,
            lastName: profile?.lastName ?? null,
            image: profile?.image ?? null,
            role: profile?.roles[0]?.name || 'user',
            permissions,
            token: tokenHeader ?? null,
          },
        });
      } catch (err: any) {
        if (err?.code === 'EMAIL_VERIFICATION_REQUIRED') {
          return reply.status(403).send({
            error: 'Email verification required. Please check your inbox.',
            code: 'EMAIL_VERIFICATION_REQUIRED',
          });
        }

        const isCredentialError =
          err?.message?.toLowerCase().includes('invalid') ||
          err?.message?.toLowerCase().includes('credential') ||
          err?.status === 401 ||
          err?.code === 'INVALID_PASSWORD';

        if (isCredentialError && userRecord) {
          await recordIpAttempt(prisma, request);
          await handleFailedLogin(prisma, request);
          await logAuthAttempt(normalizedEmail, false, request.ip, request.headers["user-agent"]);
          await new Promise((r) => setTimeout(r, 150 + Math.floor(Math.random() * 150)));
          return apiError(reply, 401, ErrorCodes.AUTH_INVALID_CREDENTIALS, "Invalid credentials");
        }
        
        // Log unexpected errors and return 500
        app.log.error({ err }, 'Unexpected error during login');
        captureSystemError({
          level: 'error',
          component: 'AuthRoutes',
          message: err?.message || 'Unexpected login error',
          stack: err?.stack,
          metadata: { email: normalizedEmail, code: err?.code },
        }).catch(() => {});
        return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "An error occurred during login. Please try again.");
      }
    }
  );

  // ── Get current user ─────────────────────────────────────────────────
  app.get(
    "/me",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own identity', rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const apiKeyId = request.user.apiKeyId ?? null;
      const permissionShape = JSON.stringify([...(request.user.permissions ?? [])].sort());
      const meCacheKey = `user:${request.user.userId}:key:${apiKeyId ?? 'session'}:${permissionShape}`;
      const cachedMe = meCache.get(meCacheKey);
      if (cachedMe !== undefined) {
        reply.header('content-type', 'application/json; charset=utf-8');
        return reply.send(cachedMe);
      }

      const user = await prisma.user.findUnique({
        where: { id: request.user.userId },
        select: {
          id: true, email: true, username: true, name: true, firstName: true, lastName: true,
          image: true, createdAt: true,
          preferences: true,
          roles: { select: { name: true } },
        },
      });

      if (!user) {
        return apiError(reply, 404, ErrorCodes.AUTH_USER_NOT_FOUND, "User not found");
      }

      const permissions = await loadUserPermissions(
        request.user.userId,
        apiKeyId,
        request.user.rbacPrincipal,
      );
      const meStr = JSON.stringify(serialize({
        success: true,
        data: {
          id: user.id, email: user.email, username: user.username,
          name: user.name, firstName: user.firstName, lastName: user.lastName,
          image: user.image,
          role: user.roles[0]?.name || 'user',
          permissions,
          preferences: user.preferences,
          createdAt: user.createdAt,
        },
      }));
      meCache.set(meCacheKey, meStr);
      reply.header('content-type', 'application/json; charset=utf-8');
      return reply.send(meStr);
    }
  );

  // ── Profile summary ──────────────────────────────────────────────────
  app.get(
    "/profile",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own profile data', rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userRecord = await prisma.user.findUnique({
        where: { id: request.user.userId },
        select: {
          id: true, email: true, username: true, name: true, firstName: true, lastName: true,
          image: true, emailVerified: true, twoFactorEnabled: true, createdAt: true,
          lastSuccessfulLogin: true,
          preferences: true,
          accounts: { select: { id: true, providerId: true, accountId: true, createdAt: true, updatedAt: true } },
        },
      });

      if (!userRecord) {
        return apiError(reply, 404, ErrorCodes.AUTH_USER_NOT_FOUND, "User not found");
      }

      return reply.send({
        success: true,
        data: {
          id: userRecord.id, email: userRecord.email, username: userRecord.username,
          name: userRecord.name, firstName: userRecord.firstName, lastName: userRecord.lastName,
          image: userRecord.image, emailVerified: userRecord.emailVerified,
          twoFactorEnabled: userRecord.twoFactorEnabled,
          hasPassword: userRecord.accounts.some((a) => a.providerId === "credential"),
          createdAt: userRecord.createdAt,
          lastSuccessfulLogin: userRecord.lastSuccessfulLogin,
          preferences: userRecord.preferences,
          accounts: userRecord.accounts,
        },
      });
    }
  );

  app.post(
    "/profile/sso/unlink",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own profile data' }},
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { providerId, accountId } = request.body as {
        providerId: string; accountId?: string;
      };
      // better-auth 1.7 unlinkAccount takes { accountId } only, where accountId
      // is the better-auth account row id (not the provider subject);
      // providerId is still needed for the only-sign-in-method guard below.
      if (!providerId || !accountId) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Missing providerId or accountId");
      }
      const userRecord = await prisma.user.findUnique({
        where: { id: request.user.userId },
        select: {
          accounts: { select: { providerId: true } },
        },
      });
      const remainingProviders = userRecord?.accounts.filter(a => a.providerId !== providerId && a.providerId !== 'credential') ?? [];
      const hasPassword = userRecord?.accounts.some(a => a.providerId === 'credential');
      if (!hasPassword && remainingProviders.length === 0) {
        return apiError(reply, 409, ErrorCodes.AUTH_ONLY_SIGN_IN_METHOD, 'You cannot unlink your only sign-in method. Set a password first.');
      }
      try {
        const response = await getAuth().api.unlinkAccount({
          headers: getHeaders(request),
          body: { accountId },
        });
        return reply.send(serialize({ success: true, data: response }));
      } catch (err: any) {
        request.log.error({ err }, 'Failed to unlink SSO account');
        return reply.status(500).send({
          success: false,
          error: err?.message || 'Failed to unlink SSO account',
          code: ErrorCodes.INTERNAL_ERROR,
        });
      }
    }
  );

  // ── Update profile ──────────────────────────────────────────────────
  app.patch(
    "/profile",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own profile data', rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { username, firstName, lastName } = request.body as {
        username?: string; firstName?: string; lastName?: string;
      };

      // Build update payload
      const data: Record<string, string> = {};
      if (firstName !== undefined) {
        if (firstName.length > 100) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'First name must be at most 100 characters');
        }
        data.firstName = firstName;
      }
      if (lastName !== undefined) {
        if (lastName.length > 100) {
          return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Last name must be at most 100 characters');
        }
        data.lastName = lastName;
      }
      if (username !== undefined) {
        if (!username || username.length < 3 || username.length > 32 || !/^[a-zA-Z0-9_-]+$/.test(username)) {
          return apiError(reply, 400, ErrorCodes.AUTH_INVALID_USERNAME, 'Username must be 3-32 characters and contain only letters, numbers, hyphens, and underscores');
        }
        data.username = username;
      }

      if (Object.keys(data).length === 0) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'No fields to update');
      }

      try {
        const user = await prisma.user.update({
          where: { id: request.user.userId },
          data,
          select: {
            id: true, username: true, firstName: true, lastName: true,
            email: true, roles: { select: { id: true, name: true } },
          },
        });

        // P1-30: mirror the admin.ts user_updated broadcast for self-edits.
        try {
          const wsGateway = (app as any).wsGateway;
          if (wsGateway?.pushToAdminSubscribers) {
            wsGateway.pushToAdminSubscribers('user_updated', {
              type: 'user_updated',
              userId: user.id,
              email: user.email,
              username: user.username,
              roles: user.roles,
              updatedBy: request.user.userId,
              timestamp: new Date().toISOString(),
            });
          }
        } catch { /* best-effort */ }

        // Self-edits change the /me and auth-session cached payloads — flush
        // both locally and across workers/hosts so the next /me is fresh.
        try {
          invalidateAuthSessionCache();
        } catch { /* best-effort */ }

        // Response shape unchanged: only the editable profile fields.
        return reply.send(serialize({
          success: true,
          data: {
            id: user.id,
            username: user.username,
            firstName: user.firstName,
            lastName: user.lastName,
          },
        }));
      } catch (err: any) {
        if (err.code === 'P2002' && err.meta?.target?.includes('username')) {
          return apiError(reply, 409, ErrorCodes.AUTH_USERNAME_TAKEN, 'Username already taken');
        }
        throw err;
      }
    }
  );

  // ── Update user preferences ─────────────────────────────────────────
  app.patch(
    "/profile/preferences",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own profile data', rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const preferencesSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).refine(
        obj => JSON.stringify(obj).length <= 16384,
        { message: 'Preferences payload too large' }
      );
      const parsed = preferencesSchema.safeParse(request.body);
      if (!parsed.success) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, parsed.error.issues[0]?.message || 'Invalid preferences');
      }
      if (parsed.data.locale !== undefined && !isSupportedLocale(parsed.data.locale)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Unsupported locale', {
          params: { supported: SUPPORTED_LOCALES.join(', ') },
        });
      }
      await prisma.user.update({
        where: { id: request.user.userId },
        data: { preferences: parsed.data as any },
      });
      try {
        invalidateAuthSessionCache();
      } catch { /* best-effort */ }
      return reply.send(serialize({ success: true }));
    }
  );

  // ── Avatar upload ───────────────────────────────────────────────────
  app.post(
    "/profile/avatar",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own profile data', rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const data = await request.file();
      if (!data) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'No file uploaded');
      }

      // Validate file type
      const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
      if (!allowedTypes.includes(data.mimetype)) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Only JPEG, PNG, GIF, and WebP images are allowed');
      }

      // Validate file size (max 2MB)
      const MAX_SIZE = 2 * 1024 * 1024;
      const buffer = await data.toBuffer();
      if (buffer.length > MAX_SIZE) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Image must be under 2MB');
      }

      const magic = buffer.slice(0, 4).toString('hex');
      const isJpeg = magic.startsWith('ffd8');
      const isPng = magic === '89504e47';
      const isGif = magic.startsWith('474946');
      const isWebp = buffer.slice(0, 12).toString('hex').startsWith('52494646');
      if (!isJpeg && !isPng && !isGif && !isWebp) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid image format');
      }

      // Store as data URI in the user record
      const base64 = buffer.toString('base64');
      const dataUri = `data:${data.mimetype};base64,${base64}`;

      await prisma.user.update({
        where: { id: request.user.userId },
        data: { image: dataUri },
      });

      try {
        invalidateAuthSessionCache();
      } catch { /* best-effort */ }
      return reply.send(serialize({ success: true, data: { image: dataUri } }));
    }
  );

  // ── Remove avatar ───────────────────────────────────────────────────
  app.delete(
    "/profile/avatar",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own profile data' } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      await prisma.user.update({
        where: { id: request.user.userId },
        data: { image: null },
      });
      try {
        invalidateAuthSessionCache();
      } catch { /* best-effort */ }
      return reply.send(serialize({ success: true, message: 'Avatar removed' }));
    }
  );

  // ── Personal audit log ──────────────────────────────────────────────
  app.get(
    "/profile/audit-log",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own profile data', rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { summary: "List own audit log", description: "List the caller's audit log with page/limit pagination.", tags: ["Auth"], querystring: { type: "object", properties: { page: { type: "integer", minimum: 1, maximum: 100000, default: 1 }, limit: { type: "integer", minimum: 1, maximum: 100, default: 50 } } }, response: { 200: { type: "object", additionalProperties: true } } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { page, limit } = request.query as { page?: number; limit?: number };
      const pageNum = Math.max(1, Math.floor(Number(page ?? 1)) || 1);
      const limitNum = Math.min(100, Math.max(1, Math.floor(Number(limit ?? 50)) || 50));
      const [logs, total] = await Promise.all([
        prisma.auditLog.findMany({
          where: { userId: request.user.userId },
          orderBy: { timestamp: 'desc' },
          take: limitNum,
          skip: (pageNum - 1) * limitNum,
          select: { id: true, action: true, resource: true, resourceId: true, details: true, timestamp: true },
        }),
        prisma.auditLog.count({ where: { userId: request.user.userId } }),
      ]);
      return reply.send(serialize({
        success: true,
        data: { logs, total },
        pagination: buildPaginationMeta(pageNum, limitNum, total),
      }));
    }
  );

  // ── Export account data (GDPR) ──────────────────────────────────────
  // Fans out 6 parallel queries per hit: keep a strict per-route cap.
  app.get(
    "/profile/export",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own profile data', rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;
      const [user, sessions, accounts, apiKeys, auditLogs, serverAccess] = await Promise.all([
        prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, username: true, name: true, firstName: true, lastName: true, image: true, createdAt: true, updatedAt: true },
        }),
        prisma.session.findMany({
          where: { userId },
          select: { id: true, createdAt: true, updatedAt: true, ipAddress: true, userAgent: true },
        }),
        prisma.account.findMany({
          where: { userId },
          select: { id: true, providerId: true, accountId: true, createdAt: true },
        }),
        prisma.apikey.findMany({
          where: { userId },
          select: { id: true, name: true, prefix: true, createdAt: true, lastRequest: true, requestCount: true, expiresAt: true },
        }),
        prisma.auditLog.findMany({
          where: { userId },
          orderBy: { timestamp: 'desc' },
          select: { id: true, action: true, resource: true, resourceId: true, details: true, timestamp: true },
          take: 500,
        }),
        prisma.serverAccess.findMany({
          where: { userId },
          select: { id: true, serverId: true, permissions: true, createdAt: true },
        }),
      ]);

      const exportData = {
        exportedAt: new Date().toISOString(),
        user,
        sessions: sessions.map(s => ({ ...s, id: undefined })), // don't expose session IDs
        accounts: accounts.map(a => ({ ...a, accountId: undefined })),
        apiKeys: apiKeys.map(k => ({ ...k, id: undefined, prefix: undefined, start: undefined })),
        auditLogs: auditLogs.map(l => ({ ...l, details: undefined })),
        serverAccess,
      };

      reply
        .header('Content-Type', 'application/json')
        .header('Content-Disposition', 'attachment; filename="catalyst-account-export.json"')
        .send(JSON.stringify(exportData, null, 2));
    }
  );

  // ── User's API keys overview ────────────────────────────────────────
  app.get(
    "/profile/api-keys",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own profile data' }},
    async (request: FastifyRequest, reply: FastifyReply) => {
      const keys = await prisma.apikey.findMany({
        where: { userId: request.user.userId },
        select: {
          id: true, name: true, prefix: true, start: true, enabled: true,
          allPermissions: true, permissions: true,
          lastRequest: true, requestCount: true, expiresAt: true, createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      });
      return reply.send(serialize({ success: true, data: keys }));
    }
  );

  // ── Forgot password ──────────────────────────────────────────────────
  app.post(
    "/forgot-password",
    { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { email } = request.body as { email: string };
      if (!email || !email.trim()) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Email is required");
      }

      const normalizedEmail = email.trim().toLowerCase();

      try {
        const redirectUrl = `${process.env.FRONTEND_URL || "http://localhost:5173"}/reset-password`;
        await getAuth().api.requestPasswordReset({
          body: { email: normalizedEmail, redirectTo: redirectUrl },
        });
      } catch (error: any) {
        // Log but don't expose to prevent email enumeration
        app.log.warn({ error: error.message }, "Password reset request failed");
      }

      // Always return success to prevent email enumeration
      return reply.send({ success: true, message: "If an account exists, a reset link has been sent" });
    }
  );

  // ── Validate reset token ─────────────────────────────────────────────
  app.post(
    "/reset-password/validate",
    { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { token } = request.body as { token?: string };
      if (!token) {
        await new Promise((r) => setTimeout(r, 100 + Math.floor(Math.random() * 100)));
        return reply.status(400).send({ error: "Invalid request", code: ErrorCodes.VALIDATION_ERROR, valid: false });
      }

      try {
        // Better Auth stores reset tokens as identifier `reset-password:<token>`
        // with the user id in `value` (see password.mjs resetPassword).
        const verification = await prisma.verification.findFirst({
          where: { identifier: `reset-password:${token}`, expiresAt: { gt: new Date() } },
        });
        await new Promise((r) => setTimeout(r, 100 + Math.floor(Math.random() * 100)));
        return reply.send({ success: Boolean(verification), valid: Boolean(verification), ...(verification ? {} : { error: "Invalid or expired token", code: ErrorCodes.AUTH_INVALID_RESET_TOKEN }) });
      } catch {
        await new Promise((r) => setTimeout(r, 100 + Math.floor(Math.random() * 100)));
        return reply.send({ success: false, valid: false, error: "Invalid or expired token", code: ErrorCodes.AUTH_INVALID_RESET_TOKEN });
      }
    }
  );

  // ── Delete own account ─────────────────────────────────────────────
  // Users can delete their own account if they don't own any servers.
  // Sub-users (no servers) can delete freely.
  app.post(
    "/profile/delete",
    { onRequest: [app.authenticate], config: { keyScopeExemptReason: 'self-service: caller own profile data', rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user.userId;
      const { confirm, currentPassword } = request.body as { confirm?: string; currentPassword?: string };

      if (confirm !== "DELETE") {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Confirmation required. Send { "confirm": "DELETE" } to proceed.');
      }

      if (!currentPassword) {
        return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, 'Current password is required');
      }

      // Verify current password with the non-sign-in helper. signInEmail
      // resolves with `{ twoFactorRedirect: true }` for 2FA accounts (no error)
      // and would create a partial sign-in / mint cookies; verifyPassword
      // only checks the credential against the calling session.
      try {
        await (getAuth().api as any).verifyPassword({
          headers: getHeaders(request),
          body: { password: currentPassword },
        });
      } catch {
        return apiError(reply, 401, ErrorCodes.AUTH_INVALID_CREDENTIALS, 'Invalid password');
      }

      // Check for owned servers
      const ownedServers = await prisma.server.findMany({
        where: { ownerId: userId },
        select: { id: true, name: true },
      });

      if (ownedServers.length > 0) {
        return reply.status(409).send({
          error: `You own ${ownedServers.length} server(s). Transfer or delete them before deleting your account.`,
          code: ErrorCodes.AUTH_ACCOUNT_OWNS_SERVERS,
          params: { serverCount: ownedServers.length },
          ownedServers: ownedServers.map((s) => ({ id: s.id, name: s.name })),
        });
      }

      const beforeHolders = await invariantHolderCounts(prisma);
      const userRecord = await prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, username: true },
      });
      const userEmail = userRecord?.email || '';

      try {
        await prisma.$transaction(async (tx) => {
          await tx.session.deleteMany({ where: { userId } });
          await tx.user.delete({ where: { id: userId } });
          await assertInvariantHoldersRemain(tx as unknown as PrismaClient, beforeHolders);
        }, { maxWait: 10_000, timeout: 60_000, isolationLevel: 'Serializable' });
      } catch (error) {
        if (error instanceof RbacGuardError && error.code === 'LAST_ADMIN_HOLDER') {
          return apiError(reply, 409, ErrorCodes.ADMIN_LAST_ADMIN, error.message);
        }
        throw error;
      }

      // Revoke all SFTP tokens
      await revokeSftpTokensForUser(userId);

      // Disconnect WebSocket sessions
      const wsGateway = (app as any).wsGateway;
      if (wsGateway?.disconnectUser) {
        await wsGateway.disconnectUser(userId);
      }
      // Drop the deleted user from every cached server-access allowlist
      // (local + sibling workers/hosts), not just on TTL expiry.
      try { wsGateway?.invalidateServerAccess?.(); } catch { /* ignore */ }
      try { publishCacheInvalidate('server-access', { flushAll: true }); } catch { /* degraded */ }

      // Fire webhook
      const webhookService: any = (app as any).webhookService;
      if (webhookService) {
        webhookService.userDeleted(userId, userEmail, "self-deleted", userId).catch(() => {});
      }

      // P1-30: mirror the admin.ts user_deleted broadcast for self-deletion.
      try {
        if (wsGateway?.pushToAdminSubscribers) {
          wsGateway.pushToAdminSubscribers('user_deleted', {
            type: 'user_deleted',
            userId,
            email: userEmail,
            username: userRecord?.username,
            deletedBy: userId,
            timestamp: new Date().toISOString(),
          });
        }
      } catch { /* best-effort */ }

      // Clear all better-auth cookies
      const secureAttr = process.env.NODE_ENV !== "development" && process.env.COOKIE_SECURE !== 'false' ? '; Secure' : '';
      const cookieNames = [
        'better-auth.session_token',
        'better-auth.passkey',
        'better-auth.two_factor',
      ];
      cookieNames.forEach(name => {
        reply.header('set-cookie', `${name}=; Max-Age=0; Path=/; SameSite=Strict; HttpOnly${secureAttr}`);
      });
      return reply.send({ success: true, message: "Account deleted" });
    }
  );
}
