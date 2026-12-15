import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createHash, timingSafeEqual } from "crypto";
import { prisma } from "../db.js";
import { auth } from "../auth.js";
import { runInternalSignIn } from "../lib/auth-call-context.js";
import { authHeadersFromRequest } from "../lib/auth-forward-headers.js";
import { fromNodeHeaders } from "better-auth/node";
import { z } from "zod";
import { captureSystemError } from "../services/error-logger.js";
import { withRegistrationBypass } from "../lib/registration-gate.js";
import { invalidateConfig } from "../lib/config-cache.js";
import { apiError } from "../lib/http-error.js";
import { ErrorCodes } from "../shared-types.js";
import { formatZodIssues, passwordSchema } from "../lib/validation.js";
import {
	applySetupEnvVars,
	getEnvRestartStatus,
	getSetupEnvVars,
} from "../services/env-settings.js";

const setupSchema = z.object({
	email: z.string().email("Invalid email format"),
	username: z.string().min(2).max(32),
	password: passwordSchema,
	// One-time proof for the empty-database branch. The partial-setup
	// recovery branch authenticates with the existing account password
	// instead, so this field is optional at the schema level.
	setupToken: z.string().optional(),
	panelName: z.string().min(1).max(50).default("Catalyst"),
	primaryColor: z
		.string()
		.regex(/^#[0-9a-fA-F]{6}$/, "Invalid hex color")
		.default("#c48d5a"),
	secondaryColor: z
		.string()
		.regex(/^#[0-9a-fA-F]{6}$/, "Invalid hex color")
		.default("#5ac4c2"),
	accentColor: z
		.string()
		.regex(/^#[0-9a-fA-F]{6}$/, "Invalid hex color")
		.default("#5a5cc4"),
	defaultTheme: z.enum(["light", "dark"]).default("dark"),
	logoUrl: z.string().optional(),
	metadata: z.record(z.string(), z.any()).default({}),
	// Critical environment variables captured during first-run setup. Only
	// keys flagged `setup` in the env registry are honored (see
	// applySetupEnvVars) — this endpoint is unauthenticated.
	environment: z.record(z.string(), z.string()).optional(),
});

// Helper to forward auth headers (set-cookie, set-auth-token) from better-auth
// to the Fastify reply.  Must use getSetCookie() when available because
// Headers.get("set-cookie") returns a comma-separated string which browsers
// cannot parse.
function forwardAuthHeaders(response: any, reply: FastifyReply) {
	const headers = "headers" in response ? response.headers : null;
	if (!headers) return;

	// Forward bearer token (fallback when cookies are blocked by proxies)
	const tokenHeader = headers.get?.("set-auth-token");
	if (tokenHeader) {
		reply.header("set-auth-token", tokenHeader);
		reply.header("Access-Control-Expose-Headers", "set-auth-token");
	}

	// Prefer getSetCookie() (Node 18+ / undici) — returns an array of individual cookies
	const rawSetCookie =
		typeof (headers as any).getSetCookie === "function"
			? (headers as any).getSetCookie()
			: headers.get?.("set-cookie");

	if (!rawSetCookie) return;

	const cookies: string[] = Array.isArray(rawSetCookie)
		? rawSetCookie
		: [rawSetCookie];

	for (const cookie of cookies) {
		reply.header("set-cookie", cookie);
	}
}

// ── First-run setup token ─────────────────────────────────────────────
// GHSA-6v63-f57h-h6j6: on an empty database the setup wizard is reachable
// by anyone who can reach the panel, so the first administrator must be
// gated by a secret the operator received out-of-band (installer output or
// the SETUP_TOKEN value in .env). The token is read at request time so a
// test/rotation does not require rebuilding the route module.
const SETUP_TOKEN_PLACEHOLDER = /^CHANGE_ME/;

function readConfiguredSetupToken(): string | null {
	const raw = process.env.SETUP_TOKEN;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	// Empty values and the public .env.example placeholder are treated as
	// "not configured" so a copied example can never provide a known token.
	if (!trimmed || SETUP_TOKEN_PLACEHOLDER.test(trimmed)) return null;
	return trimmed;
}

// Constant-time comparison. Hashing first gives both inputs a fixed length,
// so timingSafeEqual never throws on a length mismatch and the comparison
// does not leak the configured token's length.
function setupTokensEqual(candidate: string, expected: string): boolean {
	const candidateDigest = createHash("sha256").update(candidate, "utf8").digest();
	const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
	return timingSafeEqual(candidateDigest, expectedDigest);
}

// F23: best-effort broadcasts once setup finalizes, so already-open admin
// sessions pick up the new branding/settings and the first admin user.
// Payload shapes mirror the corresponding admin-route broadcasts.
function emitSetupCompletedEvents(
	app: FastifyInstance,
	adminUser: {
		id: string;
		email: string;
		username: string;
		createdAt: Date;
		updatedAt: Date;
		roles: { id: string; name: string }[];
	} | null,
): void {
	try {
		const gw = (app as any).wsGateway;
		if (!gw?.pushToAdminSubscribers) return;
		const timestamp = new Date().toISOString();
		gw.pushToAdminSubscribers("system_settings_updated", {
			type: "system_settings_updated",
			timestamp,
		});
		gw.pushToAdminSubscribers("theme_settings_updated", {
			type: "theme_settings_updated",
			timestamp,
		});
		if (adminUser) {
			gw.pushToAdminSubscribers("user_created", {
				type: "user_created",
				user: adminUser,
				createdBy: adminUser.id,
				timestamp,
			});
		}
	} catch { /* best-effort */ }
}

export async function setupRoutes(app: FastifyInstance) {
	const getHeaders = (request: FastifyRequest) =>
		authHeadersFromRequest(request);

	// SECURITY: persistent setup-completion flag. The historical guard was the
	// live count of users holding the "Administrator" role — which re-arms the
	// unauthenticated wizard whenever the last admin disappears (admin
	// self-delete via /api/auth/profile/delete, admin deletion by a user with
	// user.delete, or DB maintenance), letting an unauthenticated attacker
	// mint themselves a fresh administrator. A dedicated SystemSetting row
	// (same pattern as the "security" settings row) survives those events.
	const isSetupCompleted = async (): Promise<boolean> => {
		try {
			const row = await prisma.systemSetting.findUnique({
				where: { id: "setup" },
				select: { updatedAt: true, createdAt: true },
			});
			return Boolean(row);
		} catch {
			// Fail closed: if the settings table is unreadable, treat setup as done.
			return true;
		}
	};

	// The flag row is written exactly once per install (markSetupCompleted
	// below) and never deleted by the panel, so "installed" is a one-way
	// ratchet and is cached in-process. Only the "installed" answer is
	// cached — "setup required" always re-queries, so a fresh install flips
	// to the wizard the moment setup completes (markSetupCompleted sets the
	// cache directly, and workers that never saw a request have no cache to
	// be stale). The TTL is a backstop for out-of-band DB surgery.
	const SETUP_INSTALLED_CACHE_MS = 60_000;
	let setupInstalledUntil = 0;
	const rememberSetupInstalled = () => {
		setupInstalledUntil = Date.now() + SETUP_INSTALLED_CACHE_MS;
	};
	const markSetupCompleted = async (): Promise<void> => {
		await prisma.systemSetting.upsert({
			where: { id: "setup" },
			create: { id: "setup" },
			update: {},
		});
		rememberSetupInstalled();
	};

	// ── Check if setup is needed ───────────────────────────────────────
	app.get(
		"/status",
		async (_request: FastifyRequest, reply: FastifyReply) => {
			// This answer flips from true to false exactly once (when setup
			// completes). A browser or CDN replaying a cached "setupRequired:
			// true" would strand an installed panel on the wizard until it
			// expires — never let it be stored.
			reply.header("Cache-Control", "no-store");
			// Cached "installed" answer — see the ratchet note above.
			if (Date.now() < setupInstalledUntil) {
				return reply.send({ setupRequired: false });
			}
			// SECURITY: once setup has completed (flag row exists), the wizard is
			// closed permanently regardless of the live user/admin counts.
			if (await isSetupCompleted()) {
				rememberSetupInstalled();
				return reply.send({ setupRequired: false });
			}
			const userCount = await prisma.user.count();
			if (userCount > 0) {
				// Installs older than the flag row never had it written. Backfill
				// now so a later account deletion cannot re-arm the wizard.
				_request.log.warn(
					"Setup flag missing on an installed panel — backfilling setup:completed",
				);
				// Loud, not silent: see the hasInstallEvidence branch below.
				captureSystemError({
					level: "warn",
					component: "Setup",
					message:
						"Setup completion flag missing on an installed panel — setup wizard re-armed and backfilled. If theme/branding reverted to defaults, re-apply it in Admin → Theme.",
					metadata: { context: "setup_flag_backfill" },
				}).catch(() => {});
				await markSetupCompleted().catch(() => {});
				// The count itself is definitive — remember even if the
				// backfill write failed.
				rememberSetupInstalled();
				return reply.send({ setupRequired: false });
			}
			// The flag row is missing AND there are no users. If any other settings
			// row exists, this panel has run before (first setup writes the
			// "security" row) — its data is intact but the flag was lost, e.g. a
			// restore or an interrupted upgrade. Never send an installed panel
			// back to the wizard; close it and backfill instead.
			const hasInstallEvidence =
				(await prisma.systemSetting.count()) > 0 ||
				(await prisma.role.count()) > 0 ||
				(await prisma.server.count()) > 0;
			if (hasInstallEvidence) {
				_request.log.warn(
					"Setup flag missing on an installed panel — backfilling setup:completed",
				);
				// Loud, not silent: a re-armed wizard on an installed panel is
				// an integrity signal (interrupted upgrade, out-of-band DB
				// surgery, restore) and completing it re-upserts ThemeSettings
				// with wizard defaults — which has visibly reset admins' custom
				// themes. Surface it in the System Errors page so it is
				// discoverable without reading container logs.
				captureSystemError({
					level: "warn",
					component: "Setup",
					message:
						"Setup completion flag missing on an installed panel — setup wizard re-armed and backfilled. If theme/branding reverted to defaults, re-apply it in Admin → Theme.",
					metadata: { context: "setup_flag_backfill" },
				}).catch(() => {});
				await markSetupCompleted().catch(() => {});
				rememberSetupInstalled();
				return reply.send({ setupRequired: false });
			}
			return reply.send({ setupRequired: true, setupTokenRequired: true });
		},
	);

	// ── Environment variables captured during setup ────────────────────
	// Unauthenticated (setup runs before any account exists), so this exposes
	// only the registry entries explicitly flagged `setup` — never secrets.
	app.get(
		"/environment",
		{ schema: { summary: "List setup-available environment settings", tags: ["Setup"], response: { 200: { type: "object", additionalProperties: true } } } },
		async (_request: FastifyRequest, reply: FastifyReply) => {
			reply.header("Cache-Control", "no-store");
			return reply.send({ success: true, data: getSetupEnvVars() });
		},
	);

	// ── Complete initial setup ─────────────────────────────────────────
	//
	// Empty-database guard: with no users at all there is no account password
	// that could prove operator control, so the caller must present the
	// out-of-band SETUP_TOKEN. Returns true when the caller may proceed.
	const verifySetupToken = (
		reply: FastifyReply,
		candidate: string | undefined,
	): boolean => {
		const expected = readConfiguredSetupToken();
		if (!expected) {
			// Fail closed: an unconfigured server must never accept an
			// arbitrary caller-supplied token.
			apiError(
				reply,
				503,
				ErrorCodes.SETUP_TOKEN_NOT_CONFIGURED,
				"Setup token is not configured on the server. Set SETUP_TOKEN in the backend environment before completing setup.",
			);
			return false;
		}
		if (!candidate) {
			apiError(
				reply,
				400,
				ErrorCodes.SETUP_TOKEN_REQUIRED,
				"A setup token is required to complete first-run setup.",
			);
			return false;
		}
		if (!setupTokensEqual(candidate, expected)) {
			apiError(
				reply,
				403,
				ErrorCodes.SETUP_TOKEN_INVALID,
				"The setup token is invalid.",
			);
			return false;
		}
		return true;
	};
	//
	// Idempotency guard: if a user already exists but has no admin role
	// (e.g. a previous attempt crashed after user creation but before
	// role assignment), we finish the setup instead of returning 409.
	// This prevents users from being stranded on a half-completed install.
	async function ensureSetupComplete(
		reply: FastifyReply,
		parsed: z.infer<typeof setupSchema>,
		existingUser: any,
	) {
		const {
			panelName,
			primaryColor,
			secondaryColor,
			accentColor,
			defaultTheme,
			logoUrl,
			metadata: rawMetadata,
		} = parsed;
		const metadata = rawMetadata as any;

		// 1. Ensure roles exist
		const adminRole = await prisma.role.upsert({
			where: { name: "Administrator" },
			update: {
				description: "Full system access",
				permissions: ["*"],
			},
			create: {
				name: "Administrator",
				description: "Full system access",
				permissions: ["*"],
			},
		});

		// Canonical default User role — keep aligned with prisma/seed.ts
		// (TARGET-VOCABULARY §4.4): minimal read-only access; owners grant
		// file/console/power per server.
		await prisma.role.upsert({
			where: { name: "User" },
			update: {
				description: "Standard user access",
				permissions: ["server.read"],
			},
			create: {
				name: "User",
				description: "Standard user access",
				permissions: ["server.read"],
			},
		});

		// 2. Ensure user has admin role and is verified
		const userRecord = await prisma.user.findUnique({
			where: { id: existingUser.id },
			include: { roles: true },
		});

		if (userRecord) {
			const hasAdminRole = userRecord.roles.some(
				(r) => r.name === "Administrator",
			);
			if (!hasAdminRole || userRecord.role !== "administrator") {
				await prisma.user.update({
					where: { id: existingUser.id },
					data: {
						role: "administrator",
						roles: { connect: { id: adminRole.id } },
						emailVerified: true,
					},
				});
			}
		}

		// 3. Ensure theme settings exist
		await prisma.themeSettings.upsert({
			where: { id: "default" },
			update: {
				panelName,
				primaryColor,
				secondaryColor,
				accentColor,
				defaultTheme,
				logoUrl: logoUrl || null,
				metadata,
			},
			create: {
				id: "default",
				panelName,
				primaryColor,
				secondaryColor,
				accentColor,
				defaultTheme,
				logoUrl: logoUrl || null,
				metadata,
			},
		});

		// Disable open self-registration after first setup (admins re-enable via security settings).
		await prisma.systemSetting.upsert({
			where: { id: "security" },
			create: { id: "security", registrationEnabled: false },
			update: { registrationEnabled: false },
		});
		// SECURITY: recovery completions must persist the setup-completed flag too,
		// otherwise a legacy install (no flag yet) that recovers a half-created
		// admin re-arms the wizard the moment that admin is deleted.
		await markSetupCompleted();

		// 4. Fetch full user record and return success
		const fullUser = await prisma.user.findUnique({
			where: { id: existingUser.id },
			include: { roles: true },
		});

		if (!fullUser) {
			return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Failed to retrieve user record during setup recovery");
		}

		// F23: settings/branding changed and the admin was (re)provisioned.
		emitSetupCompletedEvents(app, {
			id: fullUser.id,
			email: fullUser.email,
			username: fullUser.username,
			createdAt: fullUser.createdAt,
			updatedAt: fullUser.updatedAt,
			roles: fullUser.roles.map((r) => ({ id: r.id, name: r.name })),
		});

		const envStatus = await getEnvRestartStatus();
		return reply.send({
			success: true,
			data: {
				id: fullUser.id,
				email: fullUser.email,
				username: fullUser.username,
				name: fullUser.name,
				firstName: fullUser.firstName,
				lastName: fullUser.lastName,
				image: fullUser.image,
				role: fullUser.roles[0]?.name || "Administrator",
				permissions: fullUser.roles.flatMap((r) => r.permissions),
				createdAt: fullUser.createdAt,
				panelName,
				environmentRestartRequired: envStatus.restartRequired,
			},
		});
	}

	app.post(
		"/complete",
		{
			schema: { summary: "Complete initial panel setup", tags: ["Setup"], body: { type: "object", required: ["email", "username", "password"], properties: { email: { type: "string", format: "email" }, username: { type: "string", minLength: 2, maxLength: 32 }, password: { type: "string", minLength: 12 }, setupToken: { type: "string" }, panelName: { type: "string", minLength: 1, maxLength: 50 }, primaryColor: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, secondaryColor: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, accentColor: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, defaultTheme: { type: "string", enum: ["light", "dark"] }, logoUrl: { type: "string" }, metadata: { type: "object", additionalProperties: true }, environment: { type: "object", additionalProperties: { type: "string" } } } }, response: { 200: { type: "object", additionalProperties: true }, 400: { type: "object", additionalProperties: true }, 409: { type: "object", additionalProperties: true } } },
			config: {
				rateLimit: { max: 5, timeWindow: "1 minute" },
			},
		},
		async (request: FastifyRequest, reply: FastifyReply) => {
			// 1. Ensure no users exist yet
			//
			// SECURITY: the persistent completion flag is the primary guard — if
			// setup ever ran, the wizard stays closed even when the last admin
			// account is later deleted (which would previously re-arm the
			// unauthenticated admin-creation path below).
			if (await isSetupCompleted()) {
				return apiError(reply, 409, ErrorCodes.SETUP_ALREADY_COMPLETED, "Setup has already been completed");
			}

			// The admin-count gate is a secondary check covering installs that
			// predate the flag row: if any administrator currently exists, setup
			// is complete. Determined from permission bits (wildcard or
			// admin.write), never a role NAME — a renamed admin role must not
			// re-open the setup wizard.
			let userCount = await prisma.user.count();
			const ADMIN_PERMISSION_FILTER = {
				roles: {
					some: { permissions: { hasSome: ["*", "admin.write"] } },
				},
			};
			let adminCount = await prisma.user.count({
				where: ADMIN_PERMISSION_FILTER,
			});

			if (adminCount > 0) {
				// Backfill the flag so the wizard cannot be re-armed later if all
				// admins are deleted after this point.
				await markSetupCompleted().catch(() => {});
				return apiError(reply, 409, ErrorCodes.SETUP_ALREADY_COMPLETED, "Setup has already been completed");
			}

			// 2. Validate request body
			const parsed = setupSchema.safeParse(request.body);
			if (!parsed.success) {
				return apiError(reply, 400, ErrorCodes.VALIDATION_ERROR, "Validation failed", {
					details: formatZodIssues(parsed.error.issues),
				});
			}

			// SECURITY: the out-of-band setup token gates BOTH branches. On the
			// recovery branch (users exist, no administrator) the token proves
			// operator access; the existing account's password alone is not
			// proof that the caller is the installer, so an arbitrary registered
			// user cannot promote themselves.
			let setupTokenVerified = false;
			if (userCount === 0) {
				if (!verifySetupToken(reply, parsed.data.setupToken)) {
					return reply;
				}
				setupTokenVerified = true;
			}

			// Persist the environment variables captured by the wizard. Restricted
			// to the `setup` registry keys; they need a restart to take effect, so
			// the response tells the client whether to show the reboot prompt.
			// Best-effort: a missing EnvSetting table or a bad value must never
			// block first-run setup from completing.
			try {
				await applySetupEnvVars(parsed.data.environment ?? {});
			} catch (envError) {
				request.log.warn(
					{ error: envError },
					"Setup environment capture failed — continuing setup",
				);
			}

			// 3. Partial setup recovery — an administrator-capable account may
			// already exist (e.g. a previous attempt crashed after user creation
			// but before role assignment). Finish its setup instead of rejecting,
			// but only when it is the account named in this setup request.
			//
			// SECURITY: this branch runs on a panel that has users but no
			// administrator. Promotion must never be grantable to an
			// unauthenticated caller who merely knows an email address —
			// require proof of control of the named account (its current
			// password) before elevating it. A single generic error is returned
			// whether or not the email exists, so this endpoint cannot be used
			// to enumerate accounts.
			if (adminCount === 0 && userCount > 0) {
				if (!verifySetupToken(reply, parsed.data.setupToken)) {
					return reply;
				}
				setupTokenVerified = true;
				const namedUser = await prisma.user.findUnique({
					where: { email: parsed.data.email },
				});
				if (!namedUser) {
					// Same status as the wrong-password path — a 400-vs-403 split
					// here would be an account-enumeration oracle.
					return apiError(reply, 403, ErrorCodes.SETUP_OPERATOR_VERIFICATION_FAILED, "Setup cannot be completed: verify the operator account credentials");
				}
				// Verify the caller controls this account via its existing password.
				try {
					const verify = await runInternalSignIn(() =>
						auth.api.signInEmail({
							headers: getHeaders(request),
							body: { email: parsed.data.email, password: parsed.data.password },
						}),
					);
					if (!verify?.user || (verify as any).user?.id !== namedUser.id) {
						return apiError(reply, 403, ErrorCodes.SETUP_OPERATOR_VERIFICATION_FAILED, "Setup cannot be completed: verify the operator account credentials");
					}
				} catch {
					return apiError(reply, 403, ErrorCodes.SETUP_OPERATOR_VERIFICATION_FAILED, "Setup cannot be completed: verify the operator account credentials");
				}
				return ensureSetupComplete(reply, parsed.data, namedUser);
			}

			const {
				email,
				username,
				password,
				panelName,
				primaryColor,
				secondaryColor,
				accentColor,
				defaultTheme,
				logoUrl,
				metadata: rawMetadata,
			} = parsed.data;
			const metadata = rawMetadata as any;

			// Serialize concurrent setup attempts with a Postgres advisory lock so
			// two racing requests cannot both pass the "no admin" check and create
			// two administrator accounts. (The ::text cast is required: Prisma v7
			// cannot deserialize the bare function's void result column.)
			await prisma.$queryRaw`SELECT pg_advisory_lock(7274483)::text`;
			try {
				// Re-check under the lock: another request may have won the race.
				adminCount = await prisma.user.count({
					where: ADMIN_PERMISSION_FILTER,
				});
				userCount = await prisma.user.count();
				if (adminCount > 0) {
					return apiError(reply, 409, ErrorCodes.SETUP_ALREADY_COMPLETED, "Setup has already been completed");
				}
				// Every branch (empty database and recovery) requires the
				// out-of-band setup token.
				if (!setupTokenVerified) {
					if (!verifySetupToken(reply, parsed.data.setupToken)) {
						return reply;
					}
					setupTokenVerified = true;
				}
				if (userCount > 0) {
					const namedUser = await prisma.user.findUnique({
						where: { email: parsed.data.email },
					});
					if (!namedUser) {
						// Same status as the wrong-password path — a 400-vs-403 split
						// here would be an account-enumeration oracle.
						return apiError(reply, 403, ErrorCodes.SETUP_OPERATOR_VERIFICATION_FAILED, "Setup cannot be completed: verify the operator account credentials");
					}
					// SECURITY: same proof-of-control requirement as the pre-lock
					// recovery branch — see the detailed comment there.
					try {
						const verify = await runInternalSignIn(() =>
							auth.api.signInEmail({
								headers: getHeaders(request),
								body: { email: parsed.data.email, password: parsed.data.password },
							}),
						);
						if (!verify?.user || (verify as any).user?.id !== namedUser.id) {
							return apiError(reply, 403, ErrorCodes.SETUP_OPERATOR_VERIFICATION_FAILED, "Setup cannot be completed: verify the operator account credentials");
						}
					} catch {
						return apiError(reply, 403, ErrorCodes.SETUP_OPERATOR_VERIFICATION_FAILED, "Setup cannot be completed: verify the operator account credentials");
					}
					return ensureSetupComplete(reply, parsed.data, namedUser);
				}

				try {
				// 4. Create Administrator role
				const adminRole = await prisma.role.upsert({
					where: { name: "Administrator" },
					update: {
						description: "Full system access",
						permissions: ["*"],
					},
					create: {
						name: "Administrator",
						description: "Full system access",
						permissions: ["*"],
					},
				});

				// 5. Create User role. Canonical default — keep aligned with
				// prisma/seed.ts (TARGET-VOCABULARY §4.4): minimal read-only
				// access; file/console/power is granted per server by the
				// owner, not by the global default role.
				await prisma.role.upsert({
					where: { name: "User" },
					update: {
						description: "Standard user access",
						permissions: ["server.read"],
					},
					create: {
						name: "User",
						description: "Standard user access",
						permissions: ["server.read"],
					},
				});

				// 6. Create the admin user via better-auth
				const response = await withRegistrationBypass(() =>
					auth.api.signUpEmail({
						headers: getHeaders(request),
						body: { email, password, name: username, username } as any,
						returnHeaders: true,
					}),
				);

				const data =
					"headers" in response && response.response
						? response.response
						: response;
				const user = (data as any)?.user;
				if (!user) {
					return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Failed to create admin user");
				}

				// 7. Assign Administrator role and mark email as verified
				// (the initial admin bypasses email verification — no mailer is
				// configured yet during first-time setup).
				await prisma.user.update({
					where: { id: user.id },
					data: {
						role: "administrator",
						roles: { connect: { id: adminRole.id } },
						emailVerified: true,
					},
				});

				// 8. Upsert theme settings
				await prisma.themeSettings.upsert({
					where: { id: "default" },
					update: {
						panelName,
						primaryColor,
						secondaryColor,
						accentColor,
						defaultTheme,
						logoUrl: logoUrl || null,
						metadata,
					},
					create: {
						id: "default",
						panelName,
						primaryColor,
						secondaryColor,
						accentColor,
						defaultTheme,
						logoUrl: logoUrl || null,
						metadata,
					},
				});
				// Theme settings are cached for the public endpoint — evict.
				await invalidateConfig("theme_default").catch(() => {});

				// Disable open self-registration after first setup completes.
				// Admins can re-enable via security settings or REGISTRATION_ENABLED=true.
				await prisma.systemSetting.upsert({
					where: { id: "security" },
					create: { id: "security", registrationEnabled: false },
					update: { registrationEnabled: false },
				});

				// 9. Persist the setup-completed flag — permanently closes the
				// unauthenticated setup wizard, even if every administrator is
				// later deleted (see the isSetupCompleted guard on POST /complete).
				await markSetupCompleted();

				// 10. Sign the newly created (and now verified) admin in so the
				// wizard lands on an authenticated session. better-auth does not
				// create a session during sign-up while email verification is
				// required, so signUpEmail's headers carry no session cookie.
				const sessionResponse = await auth.api.signInEmail({
					headers: getHeaders(request),
					body: { email, password, rememberMe: false },
					returnHeaders: true,
				});
				forwardAuthHeaders(sessionResponse, reply);
				if (!(sessionResponse as any)?.headers?.get?.("set-cookie")) {
					// Fallback to sign-up headers (non-verifying setups).
					forwardAuthHeaders(response, reply);
				}

				// 10. Fetch full user record and return success
				const fullUser = await prisma.user.findUnique({
					where: { id: user.id },
					include: { roles: true },
				});

				if (!fullUser) {
					return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "Failed to retrieve user record after creation");
				}

				// F23: notify any already-open admin sessions (best-effort).
				emitSetupCompletedEvents(app, {
					id: fullUser.id,
					email: fullUser.email,
					username: fullUser.username,
					createdAt: fullUser.createdAt,
					updatedAt: fullUser.updatedAt,
					roles: fullUser.roles.map((r) => ({ id: r.id, name: r.name })),
				});

				const envStatus = await getEnvRestartStatus();
				return reply.send({
					success: true,
					data: {
						id: fullUser.id,
						email: fullUser.email,
						username: fullUser.username,
						name: fullUser.name,
						firstName: fullUser.firstName,
						lastName: fullUser.lastName,
						image: fullUser.image,
						role: fullUser.roles[0]?.name || "Administrator",
						permissions: fullUser.roles.flatMap((r) => r.permissions),
						createdAt: fullUser.createdAt,
						panelName,
						environmentRestartRequired: envStatus.restartRequired,
					},
				});
				} catch (error: any) {
					captureSystemError({
						level: "error",
						component: "SetupRoutes",
						message: error?.message || "Setup failed",
						stack: error?.stack,
						metadata: { context: "setup" },
					}).catch(() => {});
					request.log.error({ error }, "Setup failed");
					return apiError(reply, 500, ErrorCodes.INTERNAL_ERROR, "An unexpected error occurred during setup");
				}
			} finally {
				await prisma
					.$queryRaw`SELECT pg_advisory_unlock(7274483)`
					.catch(() => {});
			}		},
	);
}
