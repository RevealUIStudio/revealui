FROM node:24-alpine AS workspace

RUN apk add --no-cache python3 make g++ libc6-compat
WORKDIR /repo
RUN corepack enable

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY .npmrc* tsconfig.json ./
COPY packages ./packages
COPY apps ./apps
COPY templates ./templates

# Metadata-only maintenance target uses repository config in a clean container,
# never operator npm credentials, stores or lifecycle hooks.
FROM workspace AS lockfile-generator
RUN pnpm install --lockfile-only --ignore-scripts --network-concurrency 4 --child-concurrency 2

FROM scratch AS lockfile
COPY --from=lockfile-generator /repo/pnpm-lock.yaml /pnpm-lock.yaml

FROM workspace AS builder

RUN pnpm install --frozen-lockfile --filter "@revealui/review-controller..." --network-concurrency 4 --child-concurrency 2
RUN pnpm --filter @revealui/review-controller... --workspace-concurrency 2 build
RUN --network=none pnpm --filter @revealui/review-controller deploy /app/review-controller-deploy --prod --offline --frozen-lockfile

FROM node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS publisher
WORKDIR /app
RUN groupadd --gid 1001 publisher && \
    useradd --uid 1001 --gid 1001 --create-home --home-dir /var/lib/revealfleet/publisher --shell /usr/sbin/nologin publisher && \
    chmod 700 /var/lib/revealfleet/publisher
# Named build context must supply the reviewed RevVault CLI artifact. A missing
# or mismatched digest fails the build; there is no downloaded bootstrap script.
COPY --from=revealfleet-vault-runtime /usr/local/bin/revvault /usr/local/bin/revvault
ARG REVEALFLEET_REVVAULT_SHA256
RUN printf '%s' "$REVEALFLEET_REVVAULT_SHA256" | grep -Eq '^[a-f0-9]{64}$' && \
    printf '%s  /usr/local/bin/revvault\n' "$REVEALFLEET_REVVAULT_SHA256" | sha256sum -c - && \
    /usr/local/bin/revvault --help >/dev/null
COPY --from=builder /repo/apps/review-controller/dist/publisher-run.js ./dist/publisher-run.js
COPY --from=builder /repo/apps/review-controller/config/publisher-policy.json ./config/publisher-policy.json
COPY --from=builder /repo/apps/review-controller/config/publisher-vault-policy.toml ./config/publisher-vault-policy.toml
COPY --from=builder /app/review-controller-deploy/package.json ./package.json
COPY --from=builder /app/review-controller-deploy/node_modules ./node_modules
ENV HOME=/var/lib/revealfleet/publisher
ENV NODE_ENV=production
ENV PORT=8081
USER publisher:publisher
# Service custody must be provisioned separately through maintained RevVault
# init/import. The image contains no identity, ciphertext or active capability.
RUN /usr/local/bin/revvault run --service -- /usr/local/bin/node /app/dist/publisher-run.js > /tmp/publisher-boot.log 2>&1; \
    status=$?; test "$status" -eq 1 && \
    grep -Fq 'revvault_service_capability_missing' /tmp/publisher-boot.log && \
    rm /tmp/publisher-boot.log
EXPOSE 8081
ENTRYPOINT ["/usr/local/bin/revvault"]
CMD ["run", "--service", "--", "/usr/local/bin/node", "/app/dist/publisher-run.js"]

# Explicit disposable fixture: never selected by the production Fly config.
FROM publisher AS publisher-native-tests
USER root:root
RUN apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/*
COPY apps/review-controller/scripts/test-publisher-image.mjs /native/test-publisher-image.mjs
ENTRYPOINT ["/usr/local/bin/node"]
CMD ["/native/test-publisher-image.mjs"]

FROM node:24-alpine AS controller
WORKDIR /app
COPY --from=builder /repo/apps/review-controller/dist ./dist
COPY --from=builder /app/review-controller-deploy/package.json ./package.json
COPY --from=builder /app/review-controller-deploy/node_modules ./node_modules
# The image-native account is fixed to UID/GID 1000. Code and dependencies stay
# root-owned; the controller persists only to its configured PostgreSQL service.
USER node:node
# Validate the final runtime authority before the normal no-secret boot. A future
# COPY/chown or writable dependency must fail the image build.
RUN test "$(id -u)" -eq 1000 && test "$(id -g)" -eq 1000 && \
    node -e 'const fs = require("node:fs"); function check(file) { const stat = fs.lstatSync(file); if (stat.uid !== 0 || stat.gid !== 0) throw new Error("runtime code must be root-owned"); fs.accessSync(file, fs.constants.R_OK | (stat.isDirectory() ? fs.constants.X_OK : 0)); try { fs.accessSync(file, fs.constants.W_OK); } catch (error) { if (error.code !== "EACCES") throw error; if (stat.isDirectory()) for (const name of fs.readdirSync(file)) check(file + "/" + name); return; } throw new Error("runtime code must not be writable"); } check("/app");'
# A no-secret boot must reach configuration validation. This catches missing
# runtime imports in the final image, including the externalized pg driver.
RUN node dist/index.js > /tmp/review-controller-boot.log 2>&1; \
    status=$?; \
    test "$status" -eq 1 && \
    grep -Fq 'review-controller startup failed: GITHUB_WEBHOOK_SECRET is required' /tmp/review-controller-boot.log && \
    rm /tmp/review-controller-boot.log
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080
CMD ["node", "dist/index.js"]

# Disposable PostgreSQL contract fixture; never selected by production Fly.
FROM node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS postgres-test-node
FROM postgres:18-bookworm@sha256:afc7e2d441324c0388fa80c3d24f733b4194a4eb7f47dd8ee2b08eb1a24a647c AS postgres-native-tests
COPY --from=postgres-test-node /usr/local/ /usr/local/
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable pnpm && corepack prepare pnpm@10.28.2 --activate
COPY --from=workspace /repo /repo
WORKDIR /repo
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@revealui/review-controller..." && \
    pnpm --filter "@revealui/review-controller..." --workspace-concurrency 2 build && \
    chown -R postgres:postgres /repo
WORKDIR /repo/apps/review-controller
USER postgres:postgres
ENTRYPOINT ["/usr/local/bin/node"]
CMD ["scripts/test-postgres-image.mjs"]

# Preserve the controller as the default production image.
FROM controller AS production
