# Prisma schema notes

## Generated client

The schema uses Prisma 7's `prisma-client` generator and outputs plain
TypeScript into `src/generated/prisma` (gitignored; run `pnpm --filter
catalyst-backend run db:generate` — CI and the Docker build do this). Import
the client from `generated/prisma/client.js`, never from `@prisma/client`.

## Global field omission

`src/db.ts` configures a client-wide `omit` for at-rest secret columns
(SystemSetting SMTP/provider API keys/webhook secret, database host and server
database passwords, server backup S3/SFTP credentials, SFTP permanent token
hash/ciphertext, deployment tokens, node secrets, server invite tokens and
migration job credentials). Queries that genuinely need a value opt back in
with `omit: { field: false }` or an explicit `select` (both work with Prisma's
global omit). Better Auth's models (`account.password`, `session.token`,
`twoFactor.secret`, `jwks.privateKey`, `apikey.key`) are deliberately excluded:
its Prisma adapter reads whole rows and would lose the credential material.

## SystemSetting model split — deferred

The repository audit suggested splitting the singleton `SystemSetting` table
into cohesive models. This was evaluated and intentionally **not** done in this
change because it cannot be made safely data-preserving without a larger,
separate migration project:

- Rows are keyed by magic ids (`smtp`, `security`, `localization`, `mcp`,
  `webhooks`, `backup_secondary`, `mod_manager`, `auto_update`, legacy
  `smtp`-carrying provider keys) and every service reads/updates the aggregate
  with wide `upsert`/`findUnique` calls, so moving columns into new tables
  requires a backfill/dual-read window and a coordinated rollback plan, not
  just a DDL migration.
- Several columns are already overloaded migration carriers (the webhook
  secret lived in `smtpPassword` before moving to `webhookSecret`; provider
  keys fall back from `mod_manager` to `smtp`), and the unique-id constraint
  triggers were added in recent migrations that must not be edited.
- The sensitive-column exposure this split was meant to reduce is already
  mitigated by the global Prisma `omit` above and the explicit admin masking
  paths.

Revisit only with dedicated migration steps (create new tables → backfill →
dual-write → verify → switch reads → drop old columns) in separate migrations.
