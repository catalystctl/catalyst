/**
 * Shared production guard for the development seed scripts.
 *
 * Both prisma/seed.ts and prisma/seed-admin.ts must apply the same rule:
 * production runs are refused unless SEED_ALLOW_DEFAULT_ADMIN=true is set.
 */
export function seedAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.NODE_ENV !== "production") return true;
  const override = env.SEED_ALLOW_DEFAULT_ADMIN;
  return override === "true" || override === "1";
}
