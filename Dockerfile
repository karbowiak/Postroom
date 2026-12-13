# syntax=docker/dockerfile:1.12
# Postroom in one image: the Rust server, its queue worker and scheduler, and the web app it serves
# at the same origin.
#
#   docker build -t postroom .
#   docker run -p 3210:3210 -v postroom-data:/data \
#     -e POSTROOM_PUBLIC_URL=http://localhost:3210 postroom
#
# Behind a proxy, set POSTROOM_PUBLIC_URL to the external HTTPS origin. See docs/installation.md.

ARG RUST_IMAGE=rust:1-trixie

FROM ${RUST_IMAGE} AS server
WORKDIR /src/backend
COPY backend/ ./
RUN --mount=type=cache,id=postroom-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=postroom-server-target,target=/src/backend/target \
    cargo build --release --locked --bin postroom-server \
    && cp target/release/postroom-server /postroom-server

# The web app: `nsh package --target web` of the app over the API (ApiApp.tsx). Its native module
# compiles to WebAssembly, with Clang and llvm-ar for the C parts of its dependencies.
FROM ${RUST_IMAGE} AS web
ARG NSH_VERSION=v0.8.1
ARG VERSION=0.2.0
# NSH_VERSION's archive, checked against the SHA-256 that nsh.sha256 pins.
COPY frontend/scripts/install-nsh.sh frontend/scripts/nsh.sha256 /tmp/nsh/
RUN apt-get update \
    && apt-get install -y --no-install-recommends clang llvm \
    && rm -rf /var/lib/apt/lists/* \
    && rustup target add wasm32-unknown-unknown \
    && NSH_VERSION=${NSH_VERSION} sh /tmp/nsh/install-nsh.sh
ENV PATH=/root/.nsh/bin:${PATH}
WORKDIR /src/frontend
COPY frontend/ ./
RUN --mount=type=cache,id=postroom-cargo-registry,target=/usr/local/cargo/registry \
    nsh package --target web ApiApp.tsx --app-version ${VERSION} -o /web

FROM debian:trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --home-dir /data --shell /usr/sbin/nologin postroom \
    && install -d -o postroom -g postroom -m 700 /data
COPY --from=server /postroom-server /usr/local/bin/postroom-server
COPY --from=web /web /usr/share/postroom/web
ENV POSTROOM_DATA_DIR=/data \
    POSTROOM_BIND=0.0.0.0 \
    POSTROOM_PORT=3210 \
    POSTROOM_WEB_DIR=/usr/share/postroom/web
USER postroom
VOLUME ["/data"]
EXPOSE 3210
ENTRYPOINT ["/usr/bin/tini", "--", "postroom-server"]
CMD ["serve", "--all"]
