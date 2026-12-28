ARG RUST
ARG NODE

FROM node:${NODE}-bookworm-slim AS node

FROM rust:${RUST}-bookworm
RUN rustup target add wasm32-wasip1
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
COPY src/fuyu /opt/fuyu/src/fuyu
RUN cargo build --release --locked --manifest-path /opt/fuyu/src/fuyu/Cargo.toml -p fuyu-command --target-dir /tmp/cli \
 && install /tmp/cli/release/fuyu /usr/local/bin/fuyu \
 && rm -rf /tmp/cli
