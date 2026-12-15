FROM rust:1.95.0-bookworm@sha256:6258907abe69656e41cd992e0b705cdcfabcbbe3db374f92ed2d47121282d4a1 AS builder

WORKDIR /app

# Copy Cargo files + pinned toolchain
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./

# Cache dependencies (locked/frozen: never re-resolve Cargo.lock, audit C10)
RUN mkdir src && echo "fn main() {}" > src/main.rs && cargo build --release --locked --frozen && rm -rf src

# Copy source
COPY src ./src

# Build (glibc / gnu target — matches this Debian/Ubuntu runtime image).
# Bare-metal auto-update downloads the musl asset
# (catalyst-agent-x86_64-linux-musl) from GitHub Releases; that path is separate
# from this Docker image. Do not rename the container binary to the musl asset.
RUN touch src/main.rs && cargo build --release --locked --frozen

# Runtime stage
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

# Install only ca-certificates in the runtime image. The host will provide containerd via mounted socket.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    (getent group catalyst 2>/dev/null || groupadd -r catalyst) && \
    (getent passwd catalyst 2>/dev/null || useradd -r -g catalyst -s /sbin/nologin -d /var/lib/catalyst catalyst) && \
    mkdir -p /var/lib/catalyst && \
    chown -R catalyst:catalyst /var/lib/catalyst

COPY --from=builder /app/target/release/catalyst-agent /usr/local/bin/catalyst-agent

# No EXPOSE needed — agent connects outbound only (WebSocket client + HTTP poll)

USER catalyst

# NOTE: The agent requires root at runtime for: mount/umount, CNI config,
# containerd socket access, fallocate, firewall rules, and sudo password caching.
# The `catalyst` user above is for development/testing only.
# Production deployments use the systemd service (deploy-agent.sh) which runs as root.
# Running as non-root in Docker gives a false sense of security since the agent
# cannot perform its core functions without elevated privileges.

ENTRYPOINT ["/usr/local/bin/catalyst-agent"]
CMD ["--config", "/opt/catalyst-agent/config.toml"]
