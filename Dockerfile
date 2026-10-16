# Pi Hub — single container: Rust server + embedded web assets.
# Build with docker or podman (multi-stage, no privileged steps).

# 1) Web assets
FROM docker.io/library/node:26-slim AS web
WORKDIR /build
COPY web/package.json web/package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY web/ ./
RUN npm run build

# 2) Server (rust-embed resolves ../web/dist relative to the crate root)
FROM docker.io/library/rust:1-slim-bookworm AS server
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential pkg-config \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src/server
COPY server/Cargo.toml server/Cargo.lock ./
COPY server/src ./src
COPY server/migrations ./migrations
COPY extension/src /src/extension/src
COPY --from=web /build/dist /src/web/dist
ENV CARGO_REGISTRIES_CRATES_IO_PROTOCOL=sparse
RUN cargo build --release

# 3) Runtime
FROM docker.io/library/debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 -m pihub
WORKDIR /app
COPY --from=server /src/server/target/release/pi-hub-server /app/pi-hub-server
COPY installer/ /app/installer/
RUN mkdir -p /data && chown pihub:pihub /data
USER pihub
ENV PI_HUB_BIND=0.0.0.0:8080 \
    PI_HUB_DATABASE_URL=sqlite:///data/pi-hub.db?mode=rwc \
    PI_HUB_COOKIE_SECURE=true \
    PI_HUB_INSTALL_SCRIPT=/app/installer/install.sh
EXPOSE 8080
VOLUME /data
HEALTHCHECK --interval=30s --timeout=3s CMD curl -fsS http://127.0.0.1:8080/readyz || exit 1
CMD ["/app/pi-hub-server"]
