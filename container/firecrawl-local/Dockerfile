# Firecrawl Local (AGPL-3.0, unmodified upstream source) for Sanctum's `web_read` power.
# Upstream: https://github.com/firecrawl/firecrawl/tree/main/apps/local
# Built from a pinned commit; no source changes are applied.
ARG FIRECRAWL_COMMIT=60e708c9588cdd027f24cd1b6de29abc0c6c3cb0

FROM rust:1-bookworm AS build
ARG FIRECRAWL_COMMIT
RUN apt-get update && apt-get install -y --no-install-recommends git build-essential pkg-config cmake clang \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git init firecrawl && cd firecrawl \
    && git remote add origin https://github.com/firecrawl/firecrawl.git \
    && git fetch --depth 1 origin "${FIRECRAWL_COMMIT}" \
    && git checkout --detach FETCH_HEAD
WORKDIR /src/firecrawl/apps/local
RUN cargo build --release --locked \
    && cp target/release/firecrawl-local /usr/local/bin/firecrawl-local

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 1000 --create-home firecrawl
COPY --from=build /usr/local/bin/firecrawl-local /usr/local/bin/firecrawl-local
USER 1000:1000
ENV FIRECRAWL_CLOUD=off
EXPOSE 3002
# Inside the container we bind 0.0.0.0 (required for port publishing); the host side is
# published on 127.0.0.1 only, and a non-loopback bind requires a bearer token
# (FIRECRAWL_LOCAL_TOKEN), which Sanctum generates per data dir.
ENTRYPOINT ["firecrawl-local"]
CMD ["serve", "--host", "0.0.0.0", "--port", "3002"]
