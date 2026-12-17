# Host update service (panel updates without the Docker socket)

The backend never receives `/var/run/docker.sock` (it is equivalent to host
root). Panel updates run on the host through one root-owned updater with two
triggers (issue #437):

| Mode     | Panel **Trigger Update** | Automatic host timer | Mounted in backend |
|----------|--------------------------|----------------------|--------------------|
| `both`   | yes                      | yes                  | request socket     |
| `socket` | yes                      | no                   | request socket     |
| `timer`  | no                       | yes                  | nothing            |
| `off`    | no                       | no                   | nothing            |

## Install or migrate

```bash
sudo bash install.sh --update --auto-update=both     # from the directory holding catalyst-docker/
# or directly:
sudo bash catalyst-docker/host-update/install.sh --mode both --compose-dir /opt/catalyst-docker
cd /opt/catalyst-docker && docker compose up -d       # recreate the backend with the new overlay
```

The installer writes `CATALYST_UPDATE_MODE`, `CATALYST_UPDATE_SOCKET_GROUP_ID`
and `COMPOSE_FILE` into `.env`, so a plain `docker compose up -d` keeps the
host-update overlay. It drops `docker-compose.auto-update.yml` (the deprecated
Docker-socket overlay) from the compose file list.

Options: `--schedule daily|weekly`, `--schedule-time HH:MM` (default 04:00),
`--random-delay 1h`, `--compose-files a.yml:b.yml`, `--socket-group NAME`,
`--refresh` (reinstall script/units, keep config), `--uninstall [--purge]`.

**Kill switch for automatic updates:** `sudo systemctl disable --now catalyst-update.timer`

## Policy (`/etc/catalyst-update/config`, root-owned 0600)

- The host resolves the target from published stable GitHub releases (tags
  `vX.Y.Z`, drafts and prereleases ignored). The panel can only ask for an
  update LEVEL, never a concrete version: `patch` (newest release on the same
  major.minor line), `minor` (newest release on the same major line) or `major`
  (newest release overall). There is no downgrade path.
- The current version comes from host-owned pins (`CATALYST_INSTALL_VERSION` in
  `.env`), never from the backend.
- Timer runs skip a release younger than `CATALYST_UPDATE_MIN_AGE_HOURS` (24).
  Manual triggers bypass this.
- Automatic/unqualified updates need `CATALYST_UPDATE_ALLOW_MAJOR=1` to cross a
  major boundary. An explicit `level: "major"` request from the panel is the
  admin's own opt-in and bypasses that gate for the manual run only.
- A target that failed is not retried by the timer for 6 hours. Panel triggers
  have a cooldown (`CATALYST_UPDATE_COOLDOWN_SECONDS`, 600).
- Release attestation (`CATALYST_UPDATE_VERIFY_ATTESTATION`): `auto` (default)
  verifies with `gh` when installed and otherwise relies on the release
  checksums, with a warning in the log; `1` requires `gh`; `0` disables it.
- Branch installs without `CATALYST_INSTALL_VERSION` use the running backend
  image's `org.opencontainers.image.version` label (read on the host).
- An optional GitHub token goes in `/etc/catalyst-update/gh-token`
  (root, 0600). It is passed to curl on stdin, never on the command line.

## Update transaction

1. Lock (`/var/lib/catalyst-update/update.lock`, shared with `update.sh`).
2. Snapshot the stack directory and take one `pg_dump` into
   `/var/lib/catalyst-update/backups/<UTC timestamp>/` (0700). The last 5 are kept.
3. `update.sh --version <target> --no-backup --no-db-dump`, `compose config -q`
   and `compose pull`. Any failure here restores the stack files and pins; the
   running containers are untouched.
4. `compose up -d`, then wait for `/health` to report the target version.
   Failures from this point are reported with the backup path. The database is
   **never** restored automatically.

## Protocol

```
-> {"action":"update"} | {"action":"update","level":"patch|minor|major"}
   | {"action":"status"}     (≤ 1 KiB; any other key or value rejected)
<- accepted / progress / pulling / restarting / completed / up-to-date
   deferred / busy / failed (fixed messages, never raw command output)
```

The socket accepts concurrent clients but bounds starts (trigger limit) so a
status-polling panel cannot lock it out; `host-update/install.sh` resets a
previously failed socket before re-enabling it.

## Security model

Write access to the engine socket is root-equivalent, so systemd hardening only
limits accidents. The boundary is the strict request parser, root-owned inputs
(the service refuses a group/world-writable or non-root `update.sh`, `.env`,
compose file or parent directory), and verified releases. The socket group must
not be gid 0 or the `docker` group.

## Files and logs

- `/var/lib/catalyst-update/state.json` holds the private state.
  `/run/catalyst-update-state/state.json` holds the sanitized public copy.
- `/var/lib/catalyst-update/update.log` is truncated at the start of each run.
- The journal is in `journalctl -u 'catalyst-update*'`.
