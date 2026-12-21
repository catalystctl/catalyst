# AGENTS.md

Agent instructions for the Catalyst monorepo (game-server control panel).

## Layout

- `catalyst-backend/` — Fastify 5 + Prisma 7 + PostgreSQL, TypeScript ESM. Vitest runs against the dev database.
- `catalyst-frontend/` — React 19 + Vite + Tailwind 4 + i18next, TypeScript.
- `catalyst-agent/` — the Rust node agent (`cargo`).
- `packages/plugin-sdk/` (SDK, plus its CLI in `packages/plugin-sdk/cli/`) and `packages/mcp-server/` (stdio MCP server).
- Plugin frontends live in the separate `catalystctl/catalyst-plugins` repo. CI checks it out to `catalyst-plugins/`; the panel build globs it in, so a local build needs that directory present.
- Game/app templates live in the separate `catalystctl/catalyst-templates` repo, checked out or symlinked here as `catalyst-templates/` (ignored, never committed). Add and update templates there, not in this repo — the panel imports them from it. `eggs/` is a local, ignored checkout of upstream `pterodactyl/game-eggs` used only as import-test fixtures.
  - A template is one `PTDL_v2` egg JSON named `egg-<slug>.json` plus a `README.md`, under `<category>/<game>/`. The panel's batch importer only discovers blobs whose path ends in `.json` and matches `EGG_PATH_RE` (`/egg[._-][^/]*\.json$/i` in `catalyst-backend/src/lib/template-defaults.ts:29`, applied at `catalyst-backend/src/routes/templates.ts:742`).
  - **Import Current Defaults** treats a valid `templates.json` as a curated override. Without one it imports Catalyst eggs first, then the remaining `pterodactyl/game-eggs`; Catalyst preference uses normalized template names (case/spacing and a trailing `(Catalyst)` marker), and existing exact-name rows are skipped rather than updated.
  - Egg JSON is the contract the panel reads: `name`, `startup`, `docker_images` (first entry = default image), `config.stop`, `variables`, `scripts.installation.script`. `ports: [N]` is a Catalyst extension that pre-fills the create-server port.
  - The importer rewrites `$UPPER_VAR` / `${UPPER_VAR}` in `startup` to `{{UPPER_VAR}}` only when the name is declared in `variables` or is a built-in (`SERVER_MEMORY`, `SERVER_PORT`, `SERVER_IP`, `TZ`); undeclared shell variables (`$LD_LIBRARY_PATH`, `$HOME`, `$ENS_PID`) stay literal. A pre-existing `{{VAR}}` the egg never declares becomes a shell reference (`${VAR}`) and `validateEgg` reports `UNRESOLVED_PLACEHOLDER`. `sanitizeStartupCommand` additionally restores vars assigned as `VAR=$!`, `VAR=$?`, `VAR=$0`–`$9` or `VAR=$(…)` (`catalyst-backend/src/utils/sanitize-startup.ts`). Never rely on an undeclared placeholder being substituted at runtime.
  - Wine/Proton templates: invoke the Proton binary by absolute path (a relative path makes Proton resolve a relative dist dir and it fails to find `steam.exe`), and make sure the image has glibc ≥ 2.38 + `libvulkan.so.1` for GE-Proton 11.
  - Verify locally with `shellcheck --severity=error` on `scripts.installation.script` and by running the `validate-templates.yml` workflow checks in the `catalyst-templates` repo before pushing.
- `catalyst-docker/` — the deployment compose stack (prod, dev, test, TLS overlays) and `install.sh` at the repo root.
- `tests/` — numbered bash E2E suites (`run-all-tests.sh`, `run-docker-tests.sh`) and the LXC pipeline under `tests/e2e-lxc/`.
- `scripts/` — dev infra/stack helpers, i18n checks, node tuning, diagnostics.
- Public docs live in the separate `catalystctl/catalyst-doc` repo (docs site source + docs agent). It is NOT a submodule: clone it next to this repo (`../catalyst-doc`) or anywhere else and pass `--source-repo/--docs-repo` explicitly. Never nest product work inside a docs checkout. Docs-only pushes must not trigger release builds — `auto-version.yml` ignores docs paths for exactly this reason, and nothing in a docs change may cancel an in-flight release pipeline.

## Verify before claiming something works

These are the gates CI runs. Run the ones your change touches — for anything
non-trivial, all of them:

| Area | Command |
|------|---------|
| Backend lint | `pnpm --filter catalyst-backend run lint` |
| Frontend lint | `pnpm --filter catalyst-frontend run lint` |
| Backend types | `pnpm --filter catalyst-backend run typecheck` |
| Frontend types | `cd catalyst-frontend && npx tsc --noEmit` (the Vite build does not type-check) |
| Tests | `pnpm --filter catalyst-backend run test`, `pnpm --filter catalyst-frontend exec vitest run` (the bare `test` script is watch mode) |
| Rust | `cargo fmt --manifest-path catalyst-agent/Cargo.toml -- --check`, `cargo clippy --manifest-path catalyst-agent/Cargo.toml -- -D warnings`, `cargo test --manifest-path catalyst-agent/Cargo.toml` |
| Builds | `pnpm run build:backend`, `pnpm run build:frontend` |
| Translations | `pnpm i18n:check`, `pnpm i18n:hardcoded`, `pnpm --filter catalyst-frontend run i18n:verify` |
| API contract | `pnpm --filter catalyst-backend run openapi:check` (fails when `api/openapi.json` no longer matches the route source; regenerate with `openapi:export`) |

`./run-workflow.sh` emulates the whole pipeline locally (`EVENT=push TARGET=all ./run-workflow.sh`); keep it in sync with `.github/workflows/ci.yml` (`tests/33-deploy-config.test.sh` asserts the step lists match).

## CI and releases

- Pull requests run `ci.yml` gates (lint → test → build verification, plus secret scan, deploy verification and a compose smoke test). Pushing to `main` runs `auto-version.yml`, which calls `ci.yml` as a reusable workflow (`workflow_call`) and only cuts the version tag/publishes after those gates pass. Images are built as candidate digests, smoke-tested, and only then promoted to `:latest`/version tags (`promote-images`). Keep PRs green before pushing.
- CI installs pnpm pinned to `12.29.0` (not `latest`). The production images intentionally pin pnpm 10.34.5 (`pnpm deploy --legacy` breaks on pnpm 12) — keep both pins explicit.
- pnpm settings that matter (overrides, `minimumReleaseAge`, hoisted linker, `allowBuilds`) live in `pnpm-workspace.yaml`; `.npmrc` only carries auth/registry settings on pnpm 11+. `minimumReleaseAge` is 1440 minutes (24 h); do not pass `--config.minimumReleaseAge=0` in workflows.
- Base and runtime images are pinned by digest in Dockerfiles and compose files; bump them deliberately.
- `cargo audit` and `cargo deny` are blocking; the zizmor workflow lint is blocking on medium+ findings and advisory for info/low.
- Work in this repo is landed by pushing to `main`. Open a PR only when asked.

## i18n rules

- English (`en`) is the source language; every user-visible string goes through `t()`.
- Catalogs: `catalyst-frontend/src/i18n/locales/{en,fr,ru,zh-CN}/<namespace>.json` and `catalyst-backend/src/i18n/locales/{en,fr,ru,zh-CN}/email.json` (account emails and alerts).
- Add the string in code first, then run `pnpm --filter catalyst-frontend run i18n:extract`. The extractor owns key order — never hand-reorder or invent keys; `i18n:verify` fails when the catalogs drift from the code.
- Add every new key to `en`, `fr`, `ru` and `zh-CN` in the same change: `pnpm i18n:check` requires every translated locale to stay 100% translated (`--strict` also fails on empty values).
- Backend errors carry stable codes from `catalyst-backend/src/lib/error-codes/*.ts`; the frontend translates them (`catalyst-frontend/src/i18n/locales/en/errors.json`, `catalyst-frontend/src/i18n/api-errors.ts`). Emit with `apiError(reply, status, code, message, { params })` and pass `params` for every `{{placeholder}}` in the message.
- `pnpm i18n:hardcoded` enforces that: CI fails on any literal string the linter
  finds that is neither translated nor listed in `scripts/i18n-hardcoded-baseline.json`
  (each entry there carries a reason). Wrap new copy in `t()`; for text that must
  stay literal, record it with `node scripts/i18n-hardcoded-check.mjs --update`
  and explain why.
- Deliberately left in English: stored data (role, node, server, template, plugin names and descriptions, free-form audit detail), technical strings (units, ids, product names, shell commands, code samples, keyboard keys), console output from the game process or the agent, and third-party plugin UI. Chinese uses the formal 您 form, French the formal vous form.
- The zh-CN and fr catalogs were produced by machine translation; wording fixes from native speakers are wanted (issue #251).

## Conventions

- A request-body schema must accept what the panel legitimately sends back. The
  panel round-trips stored values (the whole environment map, a server's own
  name, its `networkMode`, its allocation quotas), and stored data can predate
  the current form: imported eggs carry `"default_value": ""`, Pterodactyl
  migration keeps names with characters the name pattern rejects, and legacy
  rows hold non-string scalars. A schema stricter than that data rejects a value
  the UI offered and the user sees only "Invalid request body" (the 1.88.x
  image-variant bug). Keep form limits and schema bounds in step —
  `catalyst-frontend/src/lib/serverLimits.ts` mirrors `lib/validation.ts`, and
  `src/__tests__/validation-contract.test.ts` pins both sides.
- `node scripts/audit-validation-contract.mjs` (in `catalyst-backend`) lists
  every validated request body, its bounds, and whether a rejection carries a
  stable code plus field details. Run it when adding a validated route or a new
  form field; it exits non-zero on an opaque rejection.
- The server's image is one choice with two stored keys, and only one of them
  is an input: `IMAGE_VARIANT` names an entry in `template.images[]`, and
  `TEMPLATE_IMAGE` is the `repo:tag` the panel resolves from it (create, update,
  install and every start recompute it, so a hand-edited value is discarded —
  `server-image-variant-update.test.ts` pins that). They live in the environment
  map with `CATALYST_NETWORK_IP`, so the raw env editor renders them read-only
  (`catalyst-frontend/src/lib/panelEnvironment.ts`, mirroring
  `catalyst-backend/src/lib/server-environment.ts`); add new panel-owned keys to
  both lists. Changing the image is the Image card's variant picker, never an env
  row.

- TypeScript toolchain: `@typescript/native` (TypeScript 7 native, bin `tsc`) is
  the build/typecheck compiler in every package; `typescript` (TypeScript 6, bin
  `tsc6`) exists only where typescript-eslint needs the JS compiler API. Both are
  pinned once in the `pnpm-workspace.yaml` catalog (`catalog:` protocol).
- API contract: canonical paths live under `/api/v1`; unversioned `/api/*`
  paths remain as deprecation-marked aliases (`Deprecation`/`Sunset`/`Link`
  headers). Errors are RFC 9457 problem details (`application/problem+json`)
  carrying the stable `code` (plus the legacy `error` alias) — emit them with
  `apiError`/`sendProblem`, never hand-rolled JSON. List endpoints share the
  `page`/`limit` convention (default 50, max 100) declared in a typed
  `querystring` schema and always return `pagination`.
- Conventional commits: the release workflow derives minor/patch bumps from them (`feat:` minor, `fix:` and `chore(deps):` patch — dependency overhauls must ship; other `chore`/`ci`/`build`/`style` never bump).
- Tests live next to the code (`src/__tests__/`, `src/**/__tests__/`). Backend tests hit the real dev database and must clean up the rows they create.
- When behaviour changes, update the matching doc: the `catalyst-doc` page for the feature, this file for contributor-facing rules, or the generated API reference (`pnpm --filter catalyst-backend run openapi:export`).
- Comments stay short and factual; explain non-obvious constraints only.
- When a change alters anything a user sees in the panel, verify it in the browser (sign-in and admin flows) before reporting it as done.

## Database migrations

- Any change to `catalyst-backend/prisma/schema.prisma` (new column, table, index or enum) must ship with a committed migration under `catalyst-backend/prisma/migrations/` in the same change, generated with `pnpm --filter catalyst-backend run db:migrate`.
- Containers only run `prisma migrate deploy` at startup (`catalyst-backend/docker-entrypoint.sh`); it applies committed migration files and never diffs `schema.prisma`. A schema change without a migration is invisible to customers' databases, and their backend fails at runtime (a missing `SystemSetting.defaultLocale` column once broke login with HTTP 500).
- Never edit or delete an already-applied migration; add a new one instead.
- Exception: a migration that shipped broken and blocks every later one by failing on existing data (e.g. `20261215050000_data_layer_constraints_and_lifecycle` failing on pre-1.97 `Backup.metadata`) must be fixed in place — no new migration can run before it succeeds. Make every statement re-runnable (`IF NOT EXISTS`, guarded `DO` blocks, `COALESCE` around nullable JSON): Prisma runs migration statements outside a transaction, so a mid-way failure leaves the earlier ones committed, and `migrate resolve --rolled-back` followed by a redeploy must complete. `migrate deploy` ignores checksum changes on applied rows; `migrate dev` on a database that applied the old checksum needs a reset.

## Local environment

- `pnpm install`, then `pnpm run dev` (backend :3000, frontend :5173). `pnpm run dev:infra` starts PostgreSQL and Redis through docker/podman compose (`catalyst-docker/`).
- Local admin account: `pnpm run db:seed:admin` (see `catalyst-backend/prisma/seed-admin.ts`).
- `prisma db push` against a long-lived dev database reports dropping legacy columns (for example `dnsEnabled`). Read what it wants to drop; for local work add new columns with plain SQL instead of accepting data loss.
