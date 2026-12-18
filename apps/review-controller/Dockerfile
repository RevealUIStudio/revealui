FROM node:26.15.0-alpine AS builder

RUN apk add --no-cache python3 make g++ libc6-compat
WORKDIR /repo
COPY scripts/docker/install-pnpm.sh /usr/local/bin/install-pnpm
RUN install-pnpm

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY .npmrc* tsconfig.json ./
COPY packages ./packages
COPY apps/review-controller ./apps/review-controller

RUN pnpm install --frozen-lockfile --filter "@revealui/review-controller..."
RUN pnpm --filter @revealui/review-controller... build
RUN pnpm --filter @revealui/review-controller deploy /app/review-controller-deploy --prod --legacy

FROM node:26.15.0-alpine
WORKDIR /app
COPY --from=builder /repo/apps/review-controller/dist ./dist
COPY --from=builder /app/review-controller-deploy/package.json ./package.json
COPY --from=builder /app/review-controller-deploy/node_modules ./node_modules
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
