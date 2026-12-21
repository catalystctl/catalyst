import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { admin, bearer, twoFactor, jwt as jwtPlugin, genericOAuth, createAccessControl } from "better-auth/plugins";
import { passkey } from "@better-auth/passkey";
import { prisma } from "./db.js";
import { captureSystemError } from "./services/error-logger.js";
import { describeError } from "./utils/describe-error.js";
import { config } from "./config.js";
import { isInternalSignIn } from "./lib/auth-call-context.js";
import {
  AUTH_CLIENT_IP_HEADER,
  readAuthHookHeader,
} from "./lib/auth-forward-headers.js";
import { passwordSchema, formatZodIssues } from "./lib/validation.js";

/**
 * Short-circuit a Better Auth before-hook with a real HTTP status. Returning
 * `{ response: { error, code }, status }` is serialized as body with HTTP 200
 * in this Better Auth version, so wrap the body in a Response object.
 */
function authHookResponse(status: number, body: Record<string, unknown>) {
  return {
    response: new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  } as any;
}

/** Request-like object for brute-force helpers from a Better Auth hook context. */
function authHookRequestLike(ctx: any): {
  ip: string;
  headers: Record<string, string>;
  socket: Record<string, unknown>;
  userForLockout?: any;
} {
  const ip =
    readAuthHookHeader(ctx?.headers, AUTH_CLIENT_IP_HEADER) ??
    readAuthHookHeader(ctx?.request?.headers, AUTH_CLIENT_IP_HEADER) ??
    "unknown";
  const userAgent =
    readAuthHookHeader(ctx?.headers, "user-agent") ??
    readAuthHookHeader(ctx?.request?.headers, "user-agent") ??
    "";
  return { ip: ip.split(",")[0].trim() || "unknown", headers: { "user-agent": userAgent }, socket: {} };
}

const baseUrl = config.auth.betterAuthUrl || config.backend.publicUrl || config.backend.externalAddress;
const authSecret = config.auth.betterAuthSecret;
if (!authSecret && config.server.nodeEnv !== "test") {
  throw new Error("BETTER_AUTH_SECRET is required");
}
// SECURITY: refuse to boot with the placeholder secrets shipped in
// .env.example — they are public values in a public repository, and a
// known BETTER_AUTH_SECRET means forgeable session cookies (full admin
// takeover). The install.sh generator always replaces them, but manual
// "cp .env.example .env" installs skip that step.
const PLACEHOLDER_PATTERN = /^CHANGE_ME/;
const INSECURE_SECRETS: Array<[string, string | undefined]> = [
  ["BETTER_AUTH_SECRET", authSecret],
  ["API_KEY_SECRET", config.auth.apiKeySecret],
  ["POSTGRES_PASSWORD", process.env.POSTGRES_PASSWORD],
  ["REDIS_PASSWORD", process.env.REDIS_PASSWORD],
  [
    "BACKUP_CREDENTIALS_ENCRYPTION_KEY",
    config.backup.credentialsEncryptionKey,
  ],
];
for (const [name, value] of INSECURE_SECRETS) {
  if (value && PLACEHOLDER_PATTERN.test(value)) {
    throw new Error(
      `${name} is still set to the public placeholder from .env.example — ` +
        `generate a real secret before starting the panel`,
    );
  }
}

// Production should serve over https so session cookies can be Secure
// HttpOnly SameSite=Lax. Warn loudly on a plain-http FRONTEND_URL (after the
// placeholder checks so those still report first); cookie `secure` is still
// forced on in production below, so cleartext cookies are never issued.
if (
  process.env.NODE_ENV === "production" &&
  process.env.FRONTEND_URL &&
  !process.env.FRONTEND_URL.startsWith("https://")
) {
  console.warn(
    "[SECURITY] FRONTEND_URL must use https:// in production so session cookies stay Secure/HttpOnly/SameSite=Lax — " +
      `got ${process.env.FRONTEND_URL}`,
  );
}

/** Validate that a URL is http(s) — allows localhost, ports, paths. */
function validateDiscoveryUrl(url: string, label: string): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return "";
    return url;
  } catch {
    captureSystemError({
      level: 'warn',
      component: 'Auth',
      message: `[SECURITY] ${label} is not a valid URL, skipping OAuth provider`,
      metadata: { provider: label },
    }).catch(() => {});
    console.warn(`[SECURITY] ${label} is not a valid URL, skipping OAuth provider`);
    return "";
  }
}

/**
 * Build OAuth provider configs from the current environment.
 * Called during initAuth() so that env vars bootstrapped from the DB
 * (via index.ts startup) are picked up correctly.
 */
export function buildOAuthConfig() {
  return [
    {
      providerId: "whmcs",
      clientId: process.env.WHMCS_OIDC_CLIENT_ID || "",
      clientSecret: process.env.WHMCS_OIDC_CLIENT_SECRET || "",
      discoveryUrl: validateDiscoveryUrl(process.env.WHMCS_OIDC_DISCOVERY_URL || "", "WHMCS_OIDC_DISCOVERY_URL"),
    },
    {
      providerId: "paymenter",
      clientId: process.env.PAYMENTER_OIDC_CLIENT_ID || "",
      clientSecret: process.env.PAYMENTER_OIDC_CLIENT_SECRET || "",
      discoveryUrl: validateDiscoveryUrl(process.env.PAYMENTER_OIDC_DISCOVERY_URL || "", "PAYMENTER_OIDC_DISCOVERY_URL"),
    },
  ].filter((provider) => provider.clientId && provider.clientSecret && provider.discoveryUrl);
}

/** Extract protocol + host from a URL string, returning null if invalid. */
function toOrigin(url: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

/** Build a deduplicated list of trusted origins from all configured sources. */
function buildTrustedOrigins(): string[] {
  const origins = [
    toOrigin(baseUrl),
    toOrigin(process.env.PUBLIC_URL || ""),
    toOrigin(process.env.FRONTEND_URL || ""),
    ...(process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map(s => toOrigin(s.trim())) : []),
    ...(process.env.NODE_ENV !== 'production'
      ? [
          "http://localhost:3000",
          "http://localhost:5173",
          "http://127.0.0.1:3000",
          "http://127.0.0.1:5173",
          ...(process.env.DEV_EXTRA_ORIGINS
            ? process.env.DEV_EXTRA_ORIGINS.split(',').map((s) => toOrigin(s.trim()))
            : []),
        ]
      : []),
  ].filter((origin): origin is string => Boolean(origin));
  return [...new Set(origins)];
}

/** Build passkey origins, filtering out http origins in production. */
function buildPasskeyOrigins(): string[] {
  const origins = buildTrustedOrigins();
  if (process.env.NODE_ENV === 'production') {
    return origins.filter((o) => !o.startsWith('http:'));
  }
  return origins;
}

/** Validate that rpID is a bare hostname (no scheme, no path, no port). */
function validateRpID(rpID?: string): string | undefined {
  if (!rpID) return undefined;
  if (/^https?:\/\//.test(rpID)) return undefined;
  if (rpID.includes('/') || rpID.includes(':')) return undefined;
  return rpID;
}

let _auth: ReturnType<typeof betterAuth> | null = null;

const DEFAULT_PANEL_NAME = "Catalyst";

// The theme row is the panel's configured identity (Admin > Theme). APP_NAME
// is only the fallback used before a theme row exists, matching the account
// emails. New TOTP enrollments read this value; existing enrollments keep the
// issuer that was written into their authenticator entry.
let configuredPanelName: string | null = null;

/**
 * Resolve the default authenticator issuer for new TOTP enrollments.
 * With no argument, uses the last theme panel name read by
 * refreshTotpIssuer(); pass an explicit value to resolve that instead.
 */
export function resolveTotpIssuer(panelName?: string | null): string {
  const configured = panelName === undefined ? configuredPanelName : panelName;
  return configured?.trim() || process.env.APP_NAME || DEFAULT_PANEL_NAME;
}

/** Refresh the cached theme panel name used for new TOTP enrollments. */
export async function refreshTotpIssuer(): Promise<void> {
  try {
    const settings = await prisma.themeSettings.findUnique({
      where: { id: "default" },
      select: { panelName: true },
    });
    configuredPanelName = settings?.panelName?.trim() || null;
  } catch {
    // Keep the previous value — a theme read failure must not block 2FA
    // enrollment. The fallback chain still resolves to APP_NAME/Catalyst.
  }
}

// better-auth reads `options.issuer` when it builds the TOTP URI, so a getter
// keeps the value current without rebuilding the auth instance.
const twoFactorOptions = {
  get issuer(): string {
    return resolveTotpIssuer();
  },
};

/** Return the initialized auth instance, throwing if not yet created. */
export function getAuth(): ReturnType<typeof betterAuth> {
  if (!_auth) {
    throw new Error("Auth has not been initialized. Call initAuth() first.");
  }
  return _auth;
}

/**
 * Initialize the auth instance. Must be called after OIDC env vars have
 * been bootstrapped from the database (in index.ts startup).
 */
export function initAuth() {
  // @ts-expect-error better-auth infers Auth<SpecificOptions> which is structurally
  // incompatible with Auth<BetterAuthOptions> due to invariant generic usage, but
  // they are identical at runtime.
  _auth = betterAuth({
    appName: process.env.APP_NAME || "Catalyst",
    baseURL: baseUrl,
    secret: authSecret as string,
    user: {
      additionalFields: {
        username: { type: "string", required: true, unique: true },
      },
    },
    session: {
      cookieCache: {
        // Disabled by default to prevent stale session data during rapid permission
        // changes and to ensure fresh role/permission resolution on every request.
        // Enable (set enabled: true) only if your deployment has very high read volume
        // and permissions change infrequently.
        enabled: false,
        maxAge: 5 * 60, // 5 minutes (better-auth uses seconds, not milliseconds)
      },
      cookie: {
        attributes: {
          sameSite: 'lax',
          // Production serves over https (fail-fast above): Secure HttpOnly
          // SameSite=Lax. Non-production keeps Secure off so local HTTP dev
          // logins still work (better-auth useSecureCookies mirrors this).
          secure: process.env.NODE_ENV === 'production',
          httpOnly: true,
          path: '/',
        }
      }
    },
    trustedOrigins: buildTrustedOrigins(),
    database: prismaAdapter(prisma, { provider: "postgresql" }),
    rateLimit: (() => {
      const fairMode =
        process.env.NODE_ENV !== "production" &&
        (process.env.DISABLE_RATE_LIMIT === "1" ||
          process.env.DISABLE_RATE_LIMIT === "true" ||
          process.env.BENCHMARK_DISABLE_RATE_LIMIT === "1" ||
          process.env.BENCHMARK_DISABLE_RATE_LIMIT === "true" ||
          process.env.BENCHMARK_FAIR === "1" ||
          process.env.BENCHMARK_FAIR === "true");
      if (fairMode) {
        return { enabled: false, window: 60, max: 1_000_000 };
      }
      return {
        enabled: true,
        window: 60,
        max: 30,
        customRules: {
          '/sign-in/email': { window: 60, max: 5 },
          '/sign-up/email': { window: 60, max: 5 },
          '/request-password-reset': { window: 300, max: 3 },
        },
      };
    })(),
    emailAndPassword: {
      enabled: true,
      // Dynamic — the admin-configurable requireEmailVerification setting is
      // enforced by the before-hook below (which reads the live DB value and
      // returns EMAIL_VERIFICATION_REQUIRED). Better Auth itself caches this
      // option at startup, so returning true here made the setting impossible
      // to turn off and surfaced an unmapped EMAIL_NOT_VERIFIED 500.
      requireEmailVerification: false,
      sendResetPassword: async ({ user, url }: { user: { email: string; name?: string | null }; url: string }) => {
        const { sendEmail } = await import("./services/mailer.js");
        const { renderResetPasswordEmail } = await import("./i18n/emails.js");
        const { localeForEmail } = await import("./i18n/user-locale.js");
        const rawPanelName = (await prisma.themeSettings.findUnique({ where: { id: 'default' } }))?.panelName || process.env.APP_NAME || 'Catalyst';
        const content = renderResetPasswordEmail({
          locale: await localeForEmail(user.email),
          panelName: rawPanelName,
          userName: user.name || '',
          url,
        });
        await sendEmail({ to: user.email, ...content });
      },
      // A password reset must invalidate every existing session, otherwise a
      // stolen session cookie survives the recovery flow.
      revokeSessionsOnPasswordReset: true,
      onPasswordReset: async () => {
        try {
          const { invalidateAuthSessionCache } = await import('./lib/auth-session-cache.js');
          invalidateAuthSessionCache();
        } catch { /* best-effort cache flush */ }
      },
      // autoSignIn defaults to true.  The custom /register route pre-checks
      // for duplicate emails/usernames (returns 409) before calling signUpEmail,
      // so email enumeration via the frontend is already prevented.
      // Setting autoSignIn to false would prevent session creation on register.
    },
    // Verification email delivery must live under `emailVerification`; Better
    // Auth reads it from there when /send-verification-email or /verify-email
    // runs (emailAndPassword only owns sign-in/reset delivery).
    emailVerification: {
      sendVerificationEmail: async ({ user, url }: { user: { email: string; name?: string | null }; url: string }) => {
        const { sendEmail } = await import("./services/mailer.js");
        const { renderVerifyEmail } = await import("./i18n/emails.js");
        const { localeForEmail } = await import("./i18n/user-locale.js");
        const rawPanelName = (await prisma.themeSettings.findUnique({ where: { id: 'default' } }))?.panelName || process.env.APP_NAME || 'Catalyst';
        const content = renderVerifyEmail({
          locale: await localeForEmail(user.email),
          panelName: rawPanelName,
          userName: user.name || '',
          url,
        });
        await sendEmail({ to: user.email, ...content });
      },
    },
    plugins: [
      bearer(),
      // skipVerificationOnEnable intentionally omitted — requiring TOTP
      // verification during enrollment ensures the user can actually generate
      // valid codes before 2FA is activated (prevents lockout).
      twoFactor(twoFactorOptions),
      jwtPlugin({
        jwt: {
          expiration: 60 * 60 * 24 * 7,
          issuer: baseUrl,
          audience: 'catalyst-api',
        },
      }),
      admin({
        roles: (() => {
          const ac = createAccessControl({
            user: ["create", "list", "set-role", "ban", "impersonate", "delete", "set-password", "get", "update"],
            session: ["list", "revoke", "delete"],
          });
          return {
            administrator: ac.newRole({
              user: ["create", "list", "set-role", "ban", "impersonate", "delete", "set-password", "get", "update"],
              session: ["list", "revoke", "delete"],
            }),
            // regular users have no admin plugin permissions
            user: ac.newRole({ user: [], session: [] }),
          };
        })(),
        adminRoles: ["administrator"],
      }),
      passkey({
        origin: buildPasskeyOrigins(),
        rpID: validateRpID(process.env.PASSKEY_RP_ID),
        advanced: {
          webAuthnChallengeCookie: "better-auth-passkey",
        },
      }),
      genericOAuth({
        config: buildOAuthConfig(),
      }),
    ],
    hooks: {
      // ── Before hooks — validation & security checks ──────────────
      before: async (ctx: any) => {
        const path = ctx.path ?? '';

        // ── Before TOTP enrollment: resolve the configured panel name ──
        // The two-factor plugin reads `issuer` when it builds the otpauth://
        // URI. Refresh it here so new enrollments use the current theme panel
        // name; already-provisioned authenticator entries are not touched.
        if (path === '/two-factor/enable') {
          await refreshTotpIssuer();
        }

        // ── Before better-auth admin endpoints: RBAC gate ───────────
        // The legacy User.role column must never be the HTTP authority
        // for /api/auth/admin/* (impersonation, ban, set-password, …).
        // Catalyst RBAC decides: only a live superuser may use this surface.
        // The User.role column is synced derived state (syncUserAdminRoleColumn)
        // so auth.api internals keep working for panel-appointed superusers.
        if (path.startsWith('/admin/') && path.length > '/admin/'.length) {
          const sessionUserId = ctx.context?.session?.user?.id;
          if (sessionUserId) {
            let allowed = false;
            try {
              const access = await getAuthAdminAccess(sessionUserId);
              allowed = access.allowed;
            } catch {
              // Fail closed: settings/DB errors must not open the admin surface.
              return {
                response: { error: 'Unable to verify admin permissions', code: 'ADMIN_PERMISSION_CHECK_FAILED' },
                status: 503,
                headers: null,
              } as any;
            }
            if (!allowed) {
              return {
                response: { error: 'Insufficient permissions', code: 'INSUFFICIENT_PERMISSIONS' },
                status: 403,
                headers: null,
              } as any;
            }
          }
          // No session: better-auth's own auth check rejects with 401.
        }

        // ── Before email sign-up: enforce registrationEnabled ─────────
        // Blocks both the better-auth catch-all (/api/auth/sign-up/email)
        // and any direct better-auth sign-up path. Custom /register also
        // checks this independently before calling signUpEmail.
        if (path === '/sign-up/email') {
          // Password policy applies to the Better Auth catch-all too, not
          // only custom /register / invite registration.
          const passwordCheck = passwordSchema.safeParse(ctx.body?.password);
          if (!passwordCheck.success) {
            return authHookResponse(400, {
              error: passwordCheck.error.issues[0]?.message || 'Password does not meet the security policy',
              code: 'VALIDATION_ERROR',
              details: formatZodIssues(passwordCheck.error.issues),
            });
          }
          try {
            // Always allow the very first account (panel setup) even if registration
            // was pre-disabled via env — otherwise first-run setup cannot complete.
            // Also allow admin-created users / invite accept via withRegistrationBypass.
            const { isRegistrationBypassed } = await import('./lib/registration-gate.js');
            if (isRegistrationBypassed()) {
              // fall through
            } else {
              const userCount = await prisma.user.count();
              if (userCount === 0) {
                // fall through — first-run setup
              } else {
                const settings = await (await import('./services/mailer.js')).getSecuritySettings();
                if (!settings.registrationEnabled) {
                  return {
                    response: {
                      error: 'Registration is disabled. Contact an administrator for an invite.',
                      code: 'REGISTRATION_DISABLED',
                    },
                    status: 403,
                    headers: null,
                  } as any;
                }
              }
            }
          } catch {
            // Fail closed if we cannot load security settings / count users.
            return {
              response: {
                error: 'Registration is temporarily unavailable',
                code: 'REGISTRATION_UNAVAILABLE',
              },
              status: 503,
              headers: null,
            } as any;
          }
        }

        // ── Before email sign-in: banned/locked/IP-limit policy ──────
        // The Better Auth catch-all (/api/auth/sign-in/email) is a second
        // password sign-in entry point; it must enforce the same account
        // lockout and IP brute-force limits as custom /login. Internal
        // callers (custom /login, setup recovery) already enforce it and
        // flag themselves via runInternalSignIn().
        if (path === '/sign-in/email' && !isInternalSignIn()) {
          const signInEmail = typeof ctx.body?.email === 'string' ? ctx.body.email : '';
          let accountRecord: { banned: boolean; lockedUntil: Date | null } | null = null;
          try {
            accountRecord = signInEmail
              ? await prisma.user.findFirst({
                  where: { email: { equals: signInEmail, mode: 'insensitive' } },
                  select: { banned: true, lockedUntil: true },
                })
              : null;
          } catch {
            // Fail closed: if the account status cannot be read, refuse sign-in.
            return authHookResponse(503, {
              error: 'Unable to verify account status. Please try again later.',
              code: 'ACCOUNT_STATUS_CHECK_FAILED',
            });
          }
          if (accountRecord?.banned) {
            return authHookResponse(403, { error: 'Account is banned', code: 'ACCOUNT_BANNED' });
          }
          if (accountRecord?.lockedUntil && new Date(accountRecord.lockedUntil) > new Date()) {
            return authHookResponse(403, {
              error: 'Account is temporarily locked due to too many failed login attempts',
              code: 'ACCOUNT_LOCKED',
            });
          }
          try {
            const { checkIpRateLimit } = await import('./middleware/brute-force.js');
            await checkIpRateLimit(prisma, authHookRequestLike(ctx) as any);
          } catch {
            return authHookResponse(429, {
              error: 'Too many login attempts. Try again later.',
              code: 'RATE_LIMITED',
            });
          }
        }

        // ── Before email sign-in: enforce email verification setting ──
        // Better Auth caches `requireEmailVerification` at startup, so
        // runtime changes to the admin setting are not reflected.  We
        // enforce it here instead, reading the latest DB value.
        if (path === '/sign-in/email') {
          try {
            const settings = await (await import('./services/mailer.js')).getSecuritySettings();
            if (settings.requireEmailVerification) {
              // Look up the user by email to check verification status
              const email = ctx.body?.email;
              if (email) {
                const user = await prisma.user.findFirst({
                  where: { email: { equals: email, mode: 'insensitive' } },
                  select: { emailVerified: true },
                });
                if (user && !user.emailVerified) {
                  return { response: { error: 'Email verification required. Please check your inbox.', code: 'EMAIL_VERIFICATION_REQUIRED' }, status: 403, headers: null } as any;
                }
              }
            }
          } catch (err) {
            // Fail closed when verification is required: settings/DB errors must not
            // allow unverified (or potentially unverified) users to sign in.
            try {
              const settings = await (await import('./services/mailer.js')).getSecuritySettings();
              if (settings.requireEmailVerification) {
                return {
                  response: {
                    error: 'Unable to verify email status. Please try again later.',
                    code: 'EMAIL_VERIFICATION_CHECK_FAILED',
                  },
                  status: 503,
                  headers: null,
                } as any;
              }
            } catch {
              // Even the settings re-read failed — default is requireEmailVerification=true
              // in DEFAULT_SECURITY_SETTINGS, so deny login.
              return {
                response: {
                  error: 'Unable to verify email status. Please try again later.',
                  code: 'EMAIL_VERIFICATION_CHECK_FAILED',
                },
                status: 503,
                headers: null,
              } as any;
            }
          }
        }

        // ── Before passkey verification: check account lockout ────────
        // Passkey sign-in bypasses the custom /login route, so it needs
        // its own brute-force guard here.  WebAuthn already prevents
        // credential guessing, but a locked account should still be
        // blocked from authenticating even with a valid passkey.
        if (path === '/passkey/verify-authentication') {
          try {
            // The request body contains response.rawId or response.id
            // which maps to a passkey credentialID → userId.
            // Since the credential→user mapping happens inside Better Auth,
            // we look up by the rawId (base64url-encoded credential ID).
            const rawId = ctx.body?.response?.rawId || ctx.body?.response?.id;
            if (rawId) {
              // base64url decode to find the credential — passkeys store
              // credentialID as base64url.  Try both raw and decoded forms.
              const passkey = await prisma.passkey.findFirst({
                where: { credentialID: rawId },
                select: { userId: true },
              });
              if (passkey) {
                const user = await prisma.user.findUnique({
                  where: { id: passkey.userId },
                  select: { banned: true, lockedUntil: true, failedLoginAttempts: true },
                });
                if (user?.banned) {
                  return { response: { error: 'Account is banned', code: 'ACCOUNT_BANNED', status: 403 }, status: 403, headers: null } as any;
                }
                if (user?.lockedUntil && new Date(user.lockedUntil) > new Date()) {
                  return { response: { error: 'Account is temporarily locked due to too many failed login attempts', code: 'ACCOUNT_LOCKED', status: 423 }, status: 423, headers: null } as any;
                }
              }
            }
          } catch (err: any) {
            captureSystemError({
              level: 'warn',
              component: 'AuthHooks',
              message: `Passkey lockout check failed: ${describeError(err)}`,
              metadata: { hook: 'before', path },
            }).catch(() => {});
            // Don't block the request if the check itself fails
          }
        }
      },

      // ── After hooks — post-processing & notifications ───────────────
      // IMPORTANT: The after hook MUST return an object (even empty {})
      // because Better Auth's runAfterHooks accesses result.headers
      // without null-checking result.  Returning undefined causes
      // "TypeError: undefined is not an object (evaluating 'result.headers')".
      after: async (ctx: any) => {
        const path = ctx.path ?? '';

        // ── After sign-up: send welcome email ───────────────────────
        if (path === '/sign-up/email') {
          const user = ctx.returned?.user ?? ctx.response?.user;
          if (user) {
            const email = user.email;
            const username = user.username || user.name || '';
            try {
              const { sendEmail } = await import('./services/mailer.js');
              const { renderWelcomeEmail } = await import('./i18n/emails.js');
              const { localeForEmail } = await import('./i18n/user-locale.js');
              const rawPanelName = (await prisma.themeSettings.findUnique({ where: { id: 'default' } }))?.panelName || process.env.APP_NAME || 'Catalyst';
              await sendEmail({
                to: email,
                ...renderWelcomeEmail({
                  locale: await localeForEmail(email),
                  panelName: rawPanelName,
                  username,
                }),
              });
            } catch (emailErr: any) {
              captureSystemError({
                level: 'warn',
                component: 'AuthHooks',
                message: `Failed to send welcome email: ${describeError(emailErr)}`,
                metadata: { emailError: emailErr?.message },
              }).catch(() => {});
            }
          }
        }

        // ── After sign-in (email): audit log, reset attempts / count failures ──
        if (path === '/sign-in/email' && !isInternalSignIn()) {
          const returned = (ctx as any).context?.returned ?? (ctx as any).returned;
          const isErrorResult =
            returned instanceof Error ||
            (returned && typeof returned === 'object' && 'statusCode' in returned && !('user' in returned));
          let user =
            returned && typeof returned === 'object' && !isErrorResult
              ? (returned as any).user
              : undefined;
          if (!user && returned && typeof returned === 'object' && (returned as any).twoFactorRedirect) {
            // Password verified; 2FA is the next step and has its own checks.
            const email = typeof ctx.body?.email === 'string' ? ctx.body.email : '';
            if (email) {
              try {
                const account = await prisma.user.findFirst({
                  where: { email: { equals: email, mode: 'insensitive' } },
                  select: { id: true, email: true, username: true },
                });
                if (account) user = account;
              } catch { /* non-critical */ }
            }
          }
          if (user) {
            // Successful sign-in — reset failed login attempts
            try {
              await prisma.user.update({
                where: { id: user.id },
                data: { failedLoginAttempts: 0, lockedUntil: null, lastFailedLogin: null, lastSuccessfulLogin: new Date() },
              });
            } catch { /* non-critical */ }

            // Audit log
            try {
              const { createAuditLog } = await import('./middleware/audit.js');
              await createAuditLog(user.id, {
                action: 'user_login',
                resource: 'user',
                resourceId: user.id,
                details: { email: user.email, username: user.username, method: 'email', outcome: 'success' },
              });
            } catch { /* non-critical */ }
          } else {
            // Failed password attempt via the catch-all: count it with the
            // same lockout/IP machinery as custom /login.
            const email = typeof ctx.body?.email === 'string' ? ctx.body.email : '';
            if (email) {
              try {
                const requestLike = authHookRequestLike(ctx);
                const account = await prisma.user.findFirst({
                  where: { email: { equals: email, mode: 'insensitive' } },
                });
                if (account) requestLike.userForLockout = account;
                const { handleFailedLogin } = await import('./middleware/brute-force.js');
                await handleFailedLogin(prisma, requestLike as any);
              } catch { /* non-critical */ }
            }
          }
        }

        // ── After sign-in (passkey): audit log + reset failed attempts ──
        if (path === '/passkey/verify-authentication') {
          const user = ctx.returned?.user ?? ctx.response?.user;
          if (user) {
            // Successful passkey sign-in — reset failed login attempts
            try {
              await prisma.user.update({
                where: { id: user.id },
                data: { failedLoginAttempts: 0, lockedUntil: null, lastFailedLogin: null, lastSuccessfulLogin: new Date() },
              });
            } catch { /* non-critical */ }

            // Audit log
            try {
              const { createAuditLog } = await import('./middleware/audit.js');
              await createAuditLog(user.id, {
                action: 'user_login',
                resource: 'user',
                resourceId: user.id,
                details: { email: user.email, username: user.username, method: 'passkey', outcome: 'success' },
              });
            } catch { /* non-critical */ }
          }
        }

        // ── After admin ban: Catalyst-specific post-processing ────────
        if (path === '/admin/ban-user') {
          const userId = ctx.body?.userId ?? ctx.returned?.user?.id;
          if (userId) {
            try {
              // Revoke SFTP tokens for the banned user
              const { revokeSftpTokensForUser } = await import('./services/sftp-token-manager.js');
              await revokeSftpTokensForUser(userId);
            } catch { /* non-critical */ }
            try {
              const { invalidateAgentApiKeyCache } = await import('./lib/agent-auth.js');
              invalidateAgentApiKeyCache();
            } catch { /* non-critical */ }
            try {
              const { invalidateVerifiedApiKeyCache } = await import('./services/api-key-service.js');
              invalidateVerifiedApiKeyCache();
            } catch { /* non-critical */ }
            try {
              const { invalidateUserPermissions } = await import('./lib/permissions-catalog.js');
              const { invalidateAdminUserCache, invalidateNodeAccessCache } = await import('./lib/permissions.js');
              invalidateUserPermissions(userId);
              invalidateAdminUserCache(userId);
              invalidateNodeAccessCache(userId);
            } catch { /* non-critical */ }
            // Cached request contexts must not outlive the ban's session
            // revocation (the out-of-band TTL would otherwise keep them warm
            // for up to its duration).
            try {
              const { invalidateAuthSessionCache } = await import('./lib/auth-session-cache.js');
              invalidateAuthSessionCache(userId);
            } catch { /* non-critical */ }

            // Disconnect WebSocket sessions
            try {
              // The wsGateway is set on the Fastify app after startup.
              // Since we're in a Better Auth hook, access it via the global app.
              const { getWsGateway } = await import('./websocket/gateway.js');
              const wsGateway = getWsGateway();
              if (wsGateway?.disconnectUser) {
                wsGateway.disconnectUser(userId);
              }
            } catch { /* non-critical */ }

            // Audit log — the admin user who performed the ban
            try {
              const adminUserId = ctx.context?.session?.user?.id;
              if (adminUserId) {
                const bannedUser = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, username: true, twoFactorEnabled: true } });
                const { createAuditLog } = await import('./middleware/audit.js');
                await createAuditLog(adminUserId, {
                  action: 'user_ban',
                  resource: 'user',
                  resourceId: userId,
                  details: {
                    email: bannedUser?.email,
                    username: bannedUser?.username,
                    reason: ctx.body?.banReason || null,
                    twoFactorEnabled: bannedUser?.twoFactorEnabled,
                    sessionsRevoked: true,
                  },
                });
              }
            } catch { /* non-critical */ }

            // Broadcast user_banned event to admin subscribers
            try {
              const { getWsGateway } = await import('./websocket/gateway.js');
              const wsGateway = getWsGateway();
              if (wsGateway?.pushToAdminSubscribers) {
                const adminUserId = ctx.context?.session?.user?.id;
                wsGateway.pushToAdminSubscribers('user_updated', {
                  type: 'user_updated',
                  userId,
                  banned: true,
                  banReason: ctx.body?.banReason || null,
                  bannedBy: adminUserId,
                  timestamp: new Date().toISOString(),
                });
              }
            } catch { /* non-critical */ }
          }
        }

        // ── After admin unban: Catalyst-specific post-processing ──────
        if (path === '/admin/unban-user') {
          const userId = ctx.body?.userId ?? ctx.returned?.user?.id;
          if (userId) {
            try {
              const { invalidateVerifiedApiKeyCache } = await import('./services/api-key-service.js');
              invalidateVerifiedApiKeyCache();
            } catch { /* non-critical */ }
            // Audit log
            try {
              const adminUserId = ctx.context?.session?.user?.id;
              if (adminUserId) {
                const unbannedUser = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, username: true } });
                const { createAuditLog } = await import('./middleware/audit.js');
                await createAuditLog(adminUserId, {
                  action: 'user_unban',
                  resource: 'user',
                  resourceId: userId,
                  details: {
                    email: unbannedUser?.email,
                    username: unbannedUser?.username,
                  },
                });
              }
            } catch { /* non-critical */ }

            // Broadcast user_unbanned event to admin subscribers
            try {
              const { getWsGateway } = await import('./websocket/gateway.js');
              const wsGateway = getWsGateway();
              if (wsGateway?.pushToAdminSubscribers) {
                const adminUserId = ctx.context?.session?.user?.id;
                wsGateway.pushToAdminSubscribers('user_updated', {
                  type: 'user_updated',
                  userId,
                  banned: false,
                  unbannedBy: adminUserId,
                  timestamp: new Date().toISOString(),
                });
              }
            } catch { /* non-critical */ }
          }
        }

        // ── After sign-out / password change / session revocation ────
        // These actions invalidate existing sessions; flush cached request
        // contexts so they never outlive the sessions they authenticate.
        // Full flush: these are rare, low-rate actions.
        if (
          path === '/sign-out' ||
          path === '/change-password' ||
          (path.startsWith('/admin/') &&
            (path.includes('session') || path.includes('password')))
        ) {
          try {
            const { invalidateAuthSessionCache } = await import('./lib/auth-session-cache.js');
            invalidateAuthSessionCache(ctx.body?.userId ?? ctx.context?.session?.user?.id);
          } catch { /* non-critical */ }
        }

        // ── User-scoped SSE events for profile-affecting mutations ──────
        // Passkey add/delete/update, SSO account unlink, and session
        // revoke/revoke-other/revoke-all change data the profile page
        // polls today. Emit a user-scoped global event (payload userId →
        // delivered only to that user's own subscribers, same rule as
        // permissions_updated) so the frontend can invalidate instead of
        // polling. Only emit on success: an APIError in ctx.returned means
        // the endpoint rejected the request.
        {
          const returned = ctx.context?.returned ?? ctx.returned;
          const isError =
            returned instanceof Error ||
            (returned !== null &&
              typeof returned === 'object' &&
              typeof (returned as { statusCode?: unknown }).statusCode === 'number' &&
              (returned as { statusCode: number }).statusCode >= 400);
          const sessionUserId = ctx.context?.session?.user?.id as string | undefined;

          if (!isError && sessionUserId) {
            let eventType: string | null = null;
            if (
              path === '/passkey/verify-registration' ||
              path === '/passkey/delete-passkey' ||
              path === '/passkey/update-passkey'
            ) {
              eventType = 'passkeys_changed';
            } else if (path === '/unlink-account') {
              eventType = 'sso_accounts_changed';
            } else if (
              path === '/revoke-session' ||
              path === '/revoke-sessions' ||
              path === '/revoke-other-sessions'
            ) {
              eventType = 'sessions_changed';
            } else if (path === '/change-password' && ctx.body?.revokeOtherSessions) {
              eventType = 'sessions_changed';
            }

            if (eventType) {
              try {
                const { getWsGateway } = await import('./websocket/gateway.js');
                const wsGateway = getWsGateway();
                if (typeof wsGateway?.pushToGlobalSubscribers === 'function') {
                  void wsGateway.pushToGlobalSubscribers(eventType, {
                    type: eventType,
                    userId: sessionUserId,
                    timestamp: Date.now(),
                  });
                }
              } catch { /* best-effort */ }
            }
          }
        }

        // Must return an object — Better Auth's runAfterHooks accesses
        // result.headers without null-checking the return value.
        return {};
      },
    },
    advanced: {
      ipAddress: {
        disableIpTracking: false,
        // Only the header our proxy/route helpers set from Fastify's
        // trustProxy-aware request.ip. Client-supplied X-Forwarded-For /
        // X-Real-IP are never trusted for Better Auth rate-limit bucketing.
        ipAddressHeaders: [AUTH_CLIENT_IP_HEADER],
      },
      crossSubDomainCookies: { enabled: false },
      useSecureCookies: process.env.NODE_ENV === 'production',
    },
  });
}

/**
 * Re-derive the better-auth `User.role` column from live RBAC state.
 * The column feeds the admin plugin's internal auth checks (auth.api
 * banUser / setUserPassword / admin endpoints) — it is DERIVED state,
 * never the HTTP authority (the /admin/ before-hook gates on
 * superuser). Called after every role mutation so panel-appointed
 * superusers keep working and demoted ones lose access.
 */
async function getAuthAdminAccess(userId: string): Promise<{ allowed: boolean; superuser: boolean }> {
  const { resolveUserCompiled } = await import('./lib/rbac/resolver.js');
  const compiled = await resolveUserCompiled({ userId, bypassCache: true });
  return { allowed: compiled.superuser, superuser: compiled.superuser };
}

export async function syncUserAdminRoleColumn(userId: string): Promise<void> {
  try {
    const access = await getAuthAdminAccess(userId);
    const nextRole = access.allowed ? 'administrator' : 'user';
    const current = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    if (current && current.role !== nextRole) {
      await prisma.user.update({
        where: { id: userId },
        data: { role: nextRole },
      });
    }
  } catch (err) {
    // Derived state must not fail the role mutation, but a silent failure left
    // stale authority in better-auth's User.role column. Record it.
    try {
      const { captureSystemError } = await import('./services/error-logger.js');
      await captureSystemError({
        level: 'warn',
        component: 'RbacRoleSync',
        message: 'Failed to sync derived User.role column',
        stack: err instanceof Error ? err.stack : undefined,
        metadata: { userId },
      });
    } catch {
      /* error logger unavailable */
    }
  }
}

export async function syncAllUserAdminRoleColumns(): Promise<void> {
  const users = await prisma.user.findMany({ select: { id: true } });
  for (const user of users) await syncUserAdminRoleColumn(user.id);
}

/** Backward-compatible proxy that delegates to the initialized auth instance. */
export const auth = new Proxy({} as ReturnType<typeof betterAuth>, {
  get(_target, prop) {
    const instance = getAuth();
    const value = Reflect.get(instance, prop);
    if (typeof value === 'function') {
      return value.bind(instance);
    }
    return value;
  },
});
