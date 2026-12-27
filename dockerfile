FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS builder
WORKDIR /app

ARG TMDBAPIKEY
ENV tmdbApiKey=${TMDBAPIKEY}

COPY package.json bun.lock ./
COPY packages ./packages

RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile

COPY vite.config.js tsconfig.json tsconfig.base.json postcss.config.mjs ./
COPY src ./src
COPY migrations ./migrations
COPY scripts/compiled-entry.ts ./scripts/compiled-entry.ts

RUN --mount=type=cache,target=/app/node_modules/.vite \
    bun run build:binary

# Image scanners cannot see packages inside the binary, so the image carries a list they can read
FROM aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36 AS sbom
WORKDIR /app
COPY package.json bun.lock ./
RUN trivy fs --format cyclonedx --output /pulsarr.cdx.json .

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
WORKDIR /app

# tini reaps zombies as PID 1, wget serves the healthcheck, su-exec drops privileges in the entrypoint
RUN apk add --no-cache tini wget su-exec libstdc++

RUN addgroup -g 1000 -S pulsarr && \
    adduser -u 1000 -G pulsarr -D -H -s /sbin/nologin pulsarr

RUN mkdir -p /app/data/db && \
    mkdir -p /app/data/logs && \
    chown -R pulsarr:pulsarr /app/data

COPY --from=builder /app/dist/pulsarr ./pulsarr
COPY --from=sbom /pulsarr.cdx.json ./pulsarr.cdx.json

COPY docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh

COPY docker-healthcheck.sh ./
RUN chmod +x docker-healthcheck.sh

COPY LICENSE* ./
COPY README.md ./

# CI passes the secret as TMDBAPIKEY; the app reads tmdbApiKey
ARG TMDBAPIKEY

ENV NODE_ENV=production
ENV tmdbApiKey=${TMDBAPIKEY}

VOLUME ["/app/data"]

EXPOSE 3003

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
  CMD ./docker-healthcheck.sh

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["./docker-entrypoint.sh"]
