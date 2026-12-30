FROM mcr.microsoft.com/devcontainers/typescript-node:26-bookworm

# Install additional system dependencies
RUN apt-get update && export DEBIAN_FRONTEND=noninteractive \
    && apt-get -y install --no-install-recommends \
        postgresql-client \
        git \
        curl \
    && apt-get clean -y \
    && rm -rf /var/lib/apt/lists/*

# Install pnpm (version managed by packageManager field in package.json)
COPY scripts/docker/install-pnpm.sh /usr/local/bin/install-pnpm
RUN install-pnpm

USER node
