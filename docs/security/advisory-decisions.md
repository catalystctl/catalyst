# Advisory reachability and upgrade decisions

Reviewed release: **v1.92.0** (`43b1b0348ab9af6504c7b3c8ea28b68fbb366a00`).
Scope: the OSV version-query matches in issue #381. This is a code-path and
build-configuration assessment, **not an exploitability claim**.

## Evidence used

- Lockfiles: `pnpm-lock.yaml` and `catalyst-agent/Cargo.lock`.
- Published backend image `ghcr.io/catalystctl/catalyst-backend:1.92.0`
  (index `sha256:4d6d961d813f98bb62fd8c06f2b41b4d4bfabb6dab6a32ad1396978cd18e50b8`,
  linux/amd64 manifest `sha256:162ee7042f6faebbc7132cbdd9229362d6c86303b9cc4380805bb9e11a9a99e8`).
  Its `app/node_modules` inventory contains cross-spawn 7.0.6, effect 3.20.0,
  extract-zip 2.0.1 and ws 8.21.3. The v1.92.0 image was assembled by a second
  `pnpm deploy --prod` resolution, so its contents are recorded separately
  from the lockfile (see #380).
- Published agent artifacts `catalyst-agent-x86_64-linux-musl` and
  `catalyst-agent-aarch64-linux-musl` from the v1.92.0 release. Embedded crate
  source paths confirm chrono 0.4.45, unsafe-libyaml 0.2.11,
  curve25519-dalek 5.0.0, url 2.5.8 and rsa 0.10.0-rc.18 in both binaries.
  The x86_64 binary contains `curve25519-dalek-5.0.0/src/backend/serial/...`
  and no `backend/avx512` or `avx512ifma` path.
- The published `catalyst-mcp.mjs` bundle contains `StdioServerTransport` but
  no cross-spawn, shebang-command, path-key or child_process code, although the
  lockfile lists the MCP SDK as a cross-spawn consumer.

## Summary

| Advisory | Package / version | Consuming component | Reachability decision | Upgrade / replacement decision |
|---|---|---|---|---|
| GHSA-ghv9-86vm-4v8m | cross-spawn 7.0.6 | Prisma CLI in backend image; eslint/MCP SDK in lock | Windows batch-file path only; no production Linux path | Upgrade to >= 7.1.0 in a routine refresh |
| GHSA-7589-6fvf-x4pw | effect 3.20.0 | `@prisma/config` in backend image | Requires `Schema.TemplateLiteral`; not used by Prisma config or Catalyst | Do not override Prisma's pin; track a Prisma release with effect >= 3.22.1 |
| GHSA-7pqw-9j4j-h8q3, GHSA-jmr9-qjv8-65gv | extract-zip 2.0.1 | Backend marketplace packaging | Admin-only install; symlink entries rejected before writes | Keep 2.0.1 with existing validation; no fixed release to take |
| RUSTSEC-2026-0543 | chrono 0.4.45 | Agent timestamps | Maintenance notice; no vulnerable operation identified | Accept for now; consider jiff/time only as a separate migration |
| RUSTSEC-2024-0449 | unsafe-libyaml 0.2.11 | Agent YAML config parser | Maintenance notice; parser hardening remains in place | Keep for now; evaluate a safe-Rust parser separately |
| RUSTSEC-2026-0620 | curve25519-dalek 5.0.0 | Agent SSH/SFTP via russh/ssh-key | AVX-512 backend only; shipped x86_64 binary uses serial/vector backends | Upgrade to >= 5.1.0 in a routine agent refresh |
| RUSTSEC-2026-0592 | url 2.5.8 | Agent HTTP/URL handling via reqwest | Requires `Url::origin()` on nested `blob:` input; no such call found | Upgrade to >= 2.5.9 in a routine agent refresh |
| RUSTSEC-2023-0071 | rsa 0.10.0-rc.18 | Agent SFTP host-key signing via russh/ssh-key | Conditional on an operator-supplied RSA host key; default is Ed25519 | Keep Ed25519 host keys; move to rsa >= 0.10.0 final via russh/ssh-key |

## Details

### [GHSA-ghv9-86vm-4v8m](https://osv.dev/vulnerability/GHSA-ghv9-86vm-4v8m) — cross-spawn 7.0.6 (fixed in 7.1.0 / 6.0.7)

- **Consuming component:** the backend image ships
  `prisma@7.10.1 -> @prisma/dev@0.24.17 -> foreground-child@3.3.1 -> cross-spawn@7.0.6`.
  The lockfile also has cross-spawn under eslint (development only) and
  `@modelcontextprotocol/sdk` (`packages/mcp-server`). The published MCP
  bundle does not include it.
- **Platform / feature gates:** Windows only, when a command is run through
  `cmd.exe` as a `.bat`/`.cmd` file and untrusted arguments reach it.
  `options.shell` is outside the advisory. Catalyst has no direct
  cross-spawn call site.
- **Reachable operations:** the production backend and agent are Linux, so the
  `cmd.exe` path is not present. The image's cross-spawn copy belongs to the
  Prisma CLI's development helper; the container entrypoint invokes the
  Prisma CLI for migrations, not that helper. Windows source/development use
  is the relevant platform, and no Catalyst code passes untrusted input to it.
- **Decision:** take cross-spawn >= 7.1.0 in the next dependency refresh (or
  a pnpm override) so the shipped inventory is clean. No emergency change for
  the Linux images.

### [GHSA-7589-6fvf-x4pw](https://osv.dev/vulnerability/GHSA-7589-6fvf-x4pw) — effect 3.20.0 (fixed in 3.22.1)

- **Consuming component:** `prisma -> @prisma/config@7.10.1 -> effect@3.20.0`
  (exact pin). The backend image contains effect 3.20.0. Catalyst source does
  not import effect.
- **Platform / feature gates:** Node.js, and only when
  `Schema.TemplateLiteral` with two or more `Schema.String` spans decodes
  untrusted input (`Schema.decodeUnknown`, `Schema.is`, HttpApi/RPC payloads).
- **Reachable operations:** the Prisma CLI loads
  `prisma/prisma.config.ts` during container startup migrations. The shipped
  `@prisma/config/dist/index.js` uses `Schema.Struct`, `Schema.String`,
  `Schema.Boolean`, `Schema.Array`, `Schema.Any` and `Schema.NonEmptyString`;
  it contains no `TemplateLiteral`. The config is admin-controlled and only
  reads `DATABASE_URL` from the environment.
- **Decision:** do not override Prisma's exact effect pin. Track a Prisma
  release that moves effect to >= 3.22.1; reassess if Catalyst adopts
  `Schema.TemplateLiteral` or exposes Prisma config decoding to untrusted
  input.

### [GHSA-7pqw-9j4j-h8q3](https://osv.dev/vulnerability/GHSA-7pqw-9j4j-h8q3) and [GHSA-jmr9-qjv8-65gv](https://osv.dev/vulnerability/GHSA-jmr9-qjv8-65gv) — extract-zip 2.0.1 (no fixed release)

- **Consuming component:** direct backend dependency
  (`catalyst-backend/package.json`, `^2.0.1`); the image ships 2.0.1.
  Production use is `extractPackage` in
  `catalyst-backend/src/plugins/marketplace/packaging.ts`, reached only from
  `PluginMarketplaceService.installFromUrl`. `POST /api/plugins/install`
  requires `admin.write`. Downloads require a marketplace-pinned 64-hex
  SHA-256 and the trusted-host/redirect checks in `downloadPackage`.
  `diagnostics-export.test.ts` uses extract-zip only on locally generated
  test archives.
- **Platform / feature gates:** any Node.js platform; the write primitive
  requires archive entries that are symlinks (including a symlink followed by
  a same-name regular file).
- **Reachable operations:** an administrator installing a marketplace
  plugin. Before extraction writes, the `onEntry` callback rejects
  non-regular types (symlink/device/FIFO) and `safeEntryName` rejects
  absolute paths, traversal segments and disallowed top-level names. Existing
  tests `rejects symlink entries` and `rejects traversal entries` pin this
  behavior. Mode 0 entries are allowed for Windows-built zips; extract-zip's
  fallback treats those as regular files/directories. The library itself
  remains unfixed.
- **Decision:** keep 2.0.1 with the current validation; do not replace it in
  this task. Track upstream extract-zip PR #160 and any fixed release. Route
  all future archive extraction through `extractPackage` rather than calling
  extract-zip directly.

### [RUSTSEC-2026-0543](https://osv.dev/vulnerability/RUSTSEC-2026-0543) — chrono 0.4.45 (unmaintained; all versions)

- **Consuming component:** direct agent dependency (`chrono` with `serde`)
  and transitively through `russh-sftp`. Both published agent binaries
  contain it.
- **Platform / feature gates:** all agent platforms. This is a maintenance
  notice, not a vulnerability with a feature-gated trigger.
- **Reachable operations:** UTC timestamps and RFC3339 formatting/parsing in
  WebSocket events, monitoring, backup, SFTP, file-tunnel and server
  lifecycle paths.
- **Decision:** accept the maintenance risk for now; no emergency replacement.
  Evaluate jiff or time in a dedicated migration if chrono remains
  unmaintained, rather than mixing it into advisory remediation.

### [RUSTSEC-2024-0449](https://osv.dev/vulnerability/RUSTSEC-2024-0449) — unsafe-libyaml 0.2.11 (unmaintained; all versions)

- **Consuming component:** `serde_yaml 0.9.34+deprecated`, a direct agent
  dependency. Both published agent binaries contain it.
- **Platform / feature gates:** all agent platforms, wherever YAML game
  configuration is parsed.
- **Reachable operations:** `config_parser::apply_yaml` reads, modifies and
  writes YAML during server lifecycle configuration. Before parsing,
  `reject_yaml_anchors` rejects anchors/aliases and a lexical depth cap is
  enforced. The files are server-local configuration, editable through the
  panel file manager.
- **Decision:** keep the current parser and hardening; no emergency change.
  Evaluate a maintained safe-Rust parser (saphyr / serde-saphyr / noyalib) in
  a dedicated change. `serde_yaml_ng` is not a fix because it also uses
  unsafe-libyaml.

### [RUSTSEC-2026-0620](https://osv.dev/vulnerability/RUSTSEC-2026-0620) — curve25519-dalek 5.0.0 (fixed in 5.1.0)

- **Consuming component:** `ed25519-dalek 3.0.0`, reached through `russh`
  and `ssh-key` for agent SSH/SFTP.
- **Platform / feature gates:** x86_64 only, and only the AVX-512 backend:
  `--cfg curve25519_dalek_backend="avx512"`, or
  `target_feature=+avx512ifma,+avx512vl` / `-C target-cpu=native` on rustc
  >= 1.89 with a capable CPU. The agent builds with rust 1.95.0, sets no such
  cfg or target features (`.cargo/config.toml` only enables `crt-static`),
  and also builds aarch64. The published x86_64 binary contains serial and
  vector backend paths and no AVX-512 markers.
- **Reachable operations:** none for the affected backend. Ed25519
  signing/verification uses the non-AVX-512 backends in the shipped x86_64
  artifact.
- **Decision:** upgrade to curve25519-dalek >= 5.1.0 in the next agent
  dependency refresh to clear the advisory; not an emergency because the
  affected backend is not built.

### [RUSTSEC-2026-0592](https://osv.dev/vulnerability/RUSTSEC-2026-0592) — url 2.5.8 (fixed in 2.5.9)

- **Consuming component:** `reqwest 0.13.5` (and `tower-http`) in the agent.
- **Platform / feature gates:** all agent platforms; requires
  `Url::origin()` / `url::quirks::origin()` on a deeply nested `blob:` URL.
- **Reachable operations:** the agent uses `Url::parse`, scheme/host checks
  and `join` for `server.backend_url` and the file-tunnel install-from-URL
  flow. `validate_install_url` restricts that flow to http/https and applies
  SSRF checks. There is no `.origin()` call in agent code, and no
  `.origin()` call in the reqwest or tower-http sources.
- **Decision:** upgrade to url >= 2.5.9 in the next agent dependency refresh
  as low-risk hardening and to clear the advisory.

### [RUSTSEC-2023-0071](https://osv.dev/vulnerability/RUSTSEC-2023-0071) — rsa 0.10.0-rc.18 (fixed in 0.10.0)

- **Consuming component:** `russh 0.65.1` and `ssh-key 0.7.0-rc.11` in the
  agent. Both published agent binaries contain rsa crate code.
- **Platform / feature gates:** all agent platforms, for RSA private-key
  operations. The rc.18 crate's own README and PKCS#1 v1.5 module still state
  that it is vulnerable to the Marvin Attack; it is a pre-release of the
  fixed 0.10 series, so the OSV range still matches it.
- **Reachable operations:** the SFTP server loads an existing host key from
  `SFTP_HOST_KEY` / `sftp.host_key_path` without restricting its algorithm.
  If that file is an RSA key, russh signs the SSH handshake with it, and
  ssh-key converts the RSA keypair into `rsa::pkcs1v15::SigningKey`. Any peer
  that can reach the SFTP port triggers the handshake signature. The default
  generated host key is Ed25519, and public-key authentication is rejected in
  favor of password tokens, so the default host-key path does not perform RSA
  private-key operations. Reachability is therefore conditional on an
  operator-provided RSA host key; this record does not claim the timing
  attack is exploitable.
- **Decision:** keep the default Ed25519 host keys and do not deploy RSA host
  keys for the agent. Track russh/ssh-key releases that move to rsa >= 0.10.0
  final and upgrade then; do not treat 0.10.0-rc.18 as fixed.

## Extraction permission scope (GHSA-vj8c-vrm8-492r)

Archive extraction in the agent (`catalyst-agent/src/file_manager.rs`,
`decompress_to`) only changes the permission bits of the entries it produced.
It never rewrites modes anywhere else in the destination, so extracting an
unrelated archive into a folder leaves the files already there exactly as they
were — an owner-only `0600` file or `0700` directory stays owner-only. This
matters on multi-user nodes, where other local accounts can read anything the
agent makes world-readable.

What extraction does guarantee:

- **Entries it produced get a usable mode.** The archive is unpacked into a
  staging directory outside every server directory and normalised *there*; the
  merge then carries those modes into the destination. Regular files become
  `0644`, entries with a recorded execute bit become `0755`, and directories
  are always traversable. This exists because Modrinth packs routinely record
  entries as mode `000`, which would otherwise extract unreadable.
- **setuid, setgid and sticky are always stripped** from everything extraction
  writes.
- **Archive symlinks are never created.** A same-name destination directory is
  merged into and keeps its own mode; only a directory the merge created takes
  the extracted mode.
- **A same-name file that an archive entry replaces takes the extracted mode.**
  Its content is now the archive's, so nothing pre-existing is exposed by it.

Operator implication: extraction is not a way to fix the modes of existing
files. To tighten or loosen files that are already in a server directory, use
the file manager's explicit permission tool or the container user's own chmod.

## Tracked separately

`ws` 8.21.3 (GHSA-37g9-w4hg-h9qr) was confirmed on the v1.92.0 backend
server path and tracked in **#376**. The fix has since landed on `main`
(lockfile now `ws 8.23.1`, issue closed); the v1.92.0 image remains the
historical evidence for this record. It is intentionally not covered by this
record.