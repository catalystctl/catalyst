# Host update service (in-panel updates without the Docker socket)

`docker-compose.auto-update.yml` keeps the panel's Update button working by
mounting `/var/run/docker.sock` into the backend. That socket is equivalent to
host root: any code-execution primitive in the web-facing backend (a plugin, an
admin API bug, an RCE in a dependency) becomes control of the host daemon and
every container on it.

This directory contains the alternative from issue #437: a systemd
socket-activated service that owns the update. The backend is given one narrow
request socket instead of the daemon socket, and can only ask for one
operation — "update this installation" — and read its progress. The update
command, the compose files and the arguments stay operator-owned on the host.

## How it works

```
backend (container)                host
  |  connect /run/catalyst-update/update.sock
  |  {"action":"update","release":"v1.94.0"}
  +-------------------------------> systemd socket unit
                                    -> catalyst-update@<conn>.service
                                       -> catalyst-update-service.sh
                                          -> update.sh --version v1.94.0
                                          -> docker compose pull
                                          -> docker compose up -d
  <- {"status":"accepted"|"pulling"|"restarting"|"failed"|"completed"}
```

The service validates the request: `action` must be `update` and `release`, when
present, must be a plain version tag (`v1.2.3`). There is no field that can
carry a command, a path or a compose file.

## Install

```bash
sudo bash catalyst-docker/host-update/install.sh --compose-dir /opt/catalyst-docker
```

Then start (or recreate) the stack with the matching overlay:

```bash
cd /opt/catalyst-docker
CATALYST_UPDATE_SOCKET_GROUP_ID="$(getent group catalyst-update | cut -d: -f3)" \
  docker compose -f docker-compose.yml -f docker-compose.host-update.yml up -d
```

Do not combine it with `docker-compose.auto-update.yml`: that overlay mounts the
Docker socket and removes the separation this service provides. When both are
present the backend prefers the host update service.

## Notes

- The socket is `root:catalyst-update` mode `0660`. The backend entrypoint joins
  the socket's group before dropping privileges (`docker-entrypoint.sh`), the
  same way it handles the Docker socket in the opt-in overlay.
- `AUTO_UPDATE_ENABLED=true` is set by the overlay; the auto-update interval and
  auto-trigger settings keep working unchanged.
- The service runs `update.sh` from the compose directory, so stack files and
  image pins move exactly as they do for a host-side update. It takes a
  pre-upgrade `pg_dump` of the running Postgres into
  `/var/lib/catalyst-update/pre-update-<timestamp>.sql` (mode 0600, last 5
  kept) before recreating containers and aborts the update if the dump fails.
- Compose overlays are honoured: the service reads `CATALYST_COMPOSE_FILES`
  (colon-separated, written by `install.sh --compose-files` or derived from
  `COMPOSE_FILE` / the compose `.env`'s `AUTO_UPDATE_DOCKER_COMPOSE_PATH`),
  passes every `-f` in order, and validates the merged config with
  `compose config` before pulling. Re-run `install.sh --compose-files
  docker-compose.yml:docker-compose.caddy.yml` if you add an overlay later.
- Update output is truncated at the start of each update request and then written
  to `/var/lib/catalyst-update/update.log` (`CATALYST_UPDATE_STATE_DIR` overrides
  the directory); the service's own stdout is in `journalctl -u 'catalyst-update@*'.
- The systemd unit is hardened (`NoNewPrivileges`, `ProtectSystem=strict`,
  `ProtectHome=read-only`, `PrivateTmp`, `PrivateDevices`, capability bounding
  set, `ReadWritePaths` limited to the compose tree, state dir, `/tmp` and the
  engine socket).
