---
title: "Monorepo Conventions"
description: "1. Create `packages/<name>/` with package.json, tsconfig.json, tsup.config.ts"
visibility: internal
status: verified
audience: agent
---

## Structure
- Apps live in `apps/`  -  deployable services (Next.js, Hono, Vite)
- Packages live in `packages/`  -  shared libraries consumed by apps
- Scripts live in `scripts/`  -  CLI tools, automation, CI gates

## Package Manager
- pnpm 10 with workspace protocol
- Internal deps use `workspace:*` (never hardcoded versions)
- Run `pnpm install:clean` (suppresses Node deprecation warnings)
- `preinstall` script enforces pnpm-only with a local node check (`scripts/setup/only-allow-pnpm.mjs`), never npx
- That check has the same limits as upstream only-allow: `--ignore-scripts` or a spoofed `npm_config_user_agent` gets past it. It is a courtesy check; the machine policy's npm and npx denies are the control

## Turborepo
- `turbo run build --parallel` for parallel builds
- `turbo run test --concurrency=2` for parallel tests
- Package-level `turbo.json` for task overrides (rare)
- Cache stored in `.turbo/` (gitignored)

## Package Conventions
- Every package has: `build`, `dev`, `lint`, `test`, `typecheck` scripts
- Build output goes to `dist/` via tsup
- Source in `src/`, tests in `src/__tests__/` or `__tests__/`
- Entry point: `src/index.ts` → `dist/index.js`
- Use `exports` field in package.json for subpath exports
- Include `files: ["dist", "README.md"]` for publishing

## Dependency Rules
- Use `syncpack` for version alignment (`pnpm deps:check`, `pnpm deps:fix`)
- Use `catalog:` for shared devDependencies (e.g., `"zod": "catalog:"`)
- pnpm overrides in root package.json for security patches
- `onlyBuiltDependencies` whitelist for native modules

## CI Gate
- `pnpm gate` runs the full CI pipeline locally: lint → typecheck → test → build
- `pnpm gate:quick` runs phase 1 only (fast feedback)
- Must pass before pushing (enforced by Husky pre-push hook)

## Adding a New Package
1. Create `packages/<name>/` with package.json, tsconfig.json, tsup.config.ts
2. Name: `@revealui/<name>`
3. Add `workspace:*` references from consuming packages
4. Register in turbo pipeline (automatic via conventions)
5. Add to CI if needed

## Publishing
- OSS packages: `publishConfig.access: "public"`, MIT license
- Pro packages (`@revealui/ai`, `@revealui/engines`, `@revealui/harnesses`, `@revealui/mcp`, `@revealui/services`): `publishConfig.access: "public"`, Fair Source (FSL-1.1-MIT), published to npm, source in-repo, converts to MIT two years after each release (see `docs/architecture/ADR-003-fair-source-licensing.md`)
- Version with changesets (`pnpm changeset`). **Publish only via GitHub Actions `release.yml` on `main` (OIDC).** Never `npm login`, never a GAT/`_authToken`, never local `npm publish` / `pnpm publish`. See rule `npm-oidc-publish`.

## Import Conventions
- Use package names (`@revealui/core`) not relative paths between packages
- Use `~/` alias within apps (maps to `src/*`)
- Use ES Modules (`import`/`export`) everywhere
