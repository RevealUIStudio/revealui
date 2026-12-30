---
title: "RevealUI"
description: "RevealUI is the agentic business runtime. People, content, offers, payments, and agents - pre-wired, open source, and ready to deploy."
visibility: public
status: verified
audience: agent
---

> **Project manager (all vendors equal):** open [`.revealui/manager.json`](.revealui/manager.json) first.
> Shared policy is generated from `@revealui/harnesses` into [`.revealui/content/`](.revealui/content/) (committed; refresh with `revealui-harnesses manager materialize`).
> Vendor adapter trees (`.claude/`, `.cursor/`, …) remain the files each harness loads until control-layer phase 2.
> This file is an adapter orientation doc, not a second policy home. See [`.revealui/README.md`](.revealui/README.md).

# RevealUI

RevealUI is the agentic business runtime. People, content, offers, payments, and agents  -  pre-wired, open source, and ready to deploy.

Mission: build the self-hosted runtime where a business and the AI agents that run it live under one roof, every agent governed and audited. See [/llms.txt](https://revealui.com/llms.txt) for the agent-readable summary and [the founder thesis](https://revealui.com/blog/ui-of-the-future) for the full argument.

## Five Primitives

1. **People**  -  authentication, sessions, RBAC/ABAC, rate limiting, brute force protection
2. **Content**  -  collections, rich text (Lexical), media, draft/live workflows, REST API
3. **Offers**  -  catalog, pricing tiers, license key management
4. **Payments**  -  Stripe checkout, subscriptions, webhooks, billing portal
5. **Agents**  -  AI agents, CRDT memory, open-model inference, orchestration (Pro tier)

## Documentation SoT

Edit monorepo **`docs/`** only. Do **not** author under `apps/docs/public/*.md`
(virtual publish plane: dev middleware + dist emit). Hand-authored exception:
`apps/docs/public/docs-pro/`. See
`docs/decisions/2026-07-29-docs-publish-plane-virtual-serve.md`.

## Stack

- React 19, Next.js 16, Node 26, TypeScript 6
- Hono (REST API with OpenAPI), Drizzle ORM (NeonDB)
- Stripe (payments), Tailwind CSS v4, Lexical (rich text), ElectricSQL (sync)
- pnpm 12, Turborepo, Biome 2, Vitest 4

## Discovery URLs

| Endpoint | URL |
|----------|-----|
| REST API | `https://api.revealui.com` |
| OpenAPI spec | `https://api.revealui.com/openapi.json` |
| Swagger UI | `https://api.revealui.com/docs` |
| A2A Agent Card | `https://api.revealui.com/.well-known/agent.json` |
| Documentation | `https://docs.revealui.com` |

## MCP Servers

12 MCP servers ship with RevealUI. The ground-truth count is the keys in the `SERVERS` map in `packages/mcp/src/cli.ts` (what `revealui-mcp` launches), enforced by `pnpm validate:claims`:

**Launchable servers:** contracts, docs, knowledge-graph, neon, next-devtools, playwright, revealui-content, revealui-email, revealui-memory, revealui-stripe, stripe, and vercel.
**Not in the launcher:** `adapter.ts` (a base class) and `code-validator.ts` (repo-only, excluded from the build).

Full details in `docs/PRO.md`.

## License

- **OSS (MIT):** @revealui/auth, @revealui/cache, @revealui/cli, @revealui/config, @revealui/contracts, @revealui/core, @revealui/db, @revealui/dev, @revealui/knowledge-graph, @revealui/openapi, @revealui/paywall, @revealui/presentation, @revealui/resilience, @revealui/router, @revealui/security, @revealui/setup, @revealui/sync, @revealui/utils, plus create-revealui, revealui, and test
- **Pro packages (FSL-1.1-MIT, source-available):** @revealui/ai, @revealui/engines, @revealui/harnesses, @revealui/mcp, @revealui/services
- **Internal (no published license):** @revealui/scripts

## Pricing Tiers

| Tier | Price | Limits |
|------|-------|--------|
| free | $0 | 1 site, 3 users, 200 req/min |
| pro | $49/mo | 5 sites, 25 users, 300 req/min |
| max | $99/mo | 15 sites, 100 users, 600 req/min |
| enterprise | inquire / Contact sales | unlimited |

## Quickstart

```bash
npm create revealui
```

## Merging into test

Feature pull requests into `test` use merge commits only:

```bash
gh pr merge <number> --merge
```

Never pass `--squash`, `--rebase`, `--admin`, or `--auto`.

## Cursor Cloud specific instructions

Cloud Agent setup installs Node `24.13.0` and pnpm `10.28.2` on `/usr/local` and symlinks them ahead of the image Node 22. `start` launches PostgreSQL 16 with pgvector, writes gitignored `.env.development.local` (local socket, `REVEALUI_ALLOW_UNLICENSED_SELF_HOST=true`), runs `pnpm --filter @revealui/db db:migrate`, and starts four tmux sessions: `marketing` (`:3000`), `docs` (`:3002`), `api` (`:3004`), and `admin` (`:4000`).

- Database URL: `postgresql://ubuntu@/revealui?host=/var/run/postgresql` (peer auth as the `ubuntu` role).
- API liveness: `curl -sf http://127.0.0.1:3004/health`. Readiness, including Postgres, is `/health/ready`.
- First admin account: `POST http://127.0.0.1:4000/api/setup` (the `/setup` page). Dev HMR websockets can fail in this VM; the setup route and server-rendered admin still work.
- Representative checks that do not need a hosted database: `pnpm --filter @revealui/utils test`, `pnpm --filter marketing typecheck`, `pnpm --filter marketing test`.

---

## Skills

A skill is a set of local instructions to follow that is stored in a `SKILL.md` file. Below is the list of skills that can be used. Each entry includes a name, description, and file path so you can open the source for full instructions when using a specific skill.

### Available skills

- next-best-practices: Next.js best practices - file conventions, RSC boundaries, data patterns, async APIs, metadata, error handling, route handlers, image/font optimization, bundling
- vitest-testing: Vitest fast unit testing framework — mocking, coverage, test filtering, fixtures. Use when writing or debugging tests in this repo.
- tailwind-v4: Tailwind CSS v4 migration and usage patterns. Use when writing or auditing Tailwind v4 utility classes.
- drizzle-db: Drizzle ORM patterns — schema definitions, migrations, queries. Use for any NeonDB / Postgres work in this repo.
- electric-sync: ElectricSQL real-time sync integration. Use when working on `@revealui/sync` or Electric shape subscriptions.
- mcp-server: MCP server authoring and adapter patterns. Use when building or debugging MCP servers in `packages/mcp`.
- multi-agent-memory: Multi-agent CRDT memory patterns. Use for `@revealui/ai` memory and A2A coordination work.
- security-hardening: Security hardening checklist for this codebase. Use when reviewing auth, headers, access control, or cryptography.
- yjs-collaboration: Yjs collaborative editing patterns. Use when working on real-time collaborative features backed by CRDT.
- revealui-doctor: Environment and dependency health check for RevealUI. Use to diagnose setup issues or verify dev environment state.
- revealui-handoff: Session handoff notes. Use to leave structured context for the next Claude Code session.
- revealui-recover: Recovery workflow for interrupted sessions or broken states.
- revealui-sync-lts: Sync repos on LTS drive with GitHub. Use when running the weekly LTS backup pipeline.
- revealui-sync-rules: Sync RevCon harness rule files across agents. Use when rules in `revcon/harnesses/rules/` change.

### How to use skills

- Discovery: The list above is the skills available in this session (name + description + file path). Skill bodies live on disk at the listed paths.
- Trigger rules: If the user names a skill (with `$SkillName` or plain text) OR the task clearly matches a skill's description shown above, you must use that skill for that turn. Multiple mentions mean use them all. Do not carry skills across turns unless re-mentioned.
- Missing/blocked: If a named skill isn't in the list or the path can't be read, say so briefly and continue with the best fallback.
- How to use a skill (progressive disclosure):
  1. After deciding to use a skill, open its `SKILL.md`. Read only enough to follow the workflow.
  2. When `SKILL.md` references relative paths (e.g., `scripts/foo.py`), resolve them relative to the skill directory listed above first, and only consider other paths if needed.
  3. If `SKILL.md` points to extra folders such as `references/`, load only the specific files needed for the request; don't bulk-load everything.
  4. If `scripts/` exist, prefer running or patching them instead of retyping large code blocks.
  5. If `assets/` or templates exist, reuse them instead of recreating from scratch.
- Coordination and sequencing:
  - If multiple skills apply, choose the minimal set that covers the request and state the order you'll use them.
  - Announce which skill(s) you're using and why (one short line). If you skip an obvious skill, say why.
- Context hygiene:
  - Keep context small: summarize long sections instead of pasting them; only load extra files when needed.
  - Avoid deep reference-chasing: prefer opening only files directly linked from `SKILL.md` unless you're blocked.
  - When variants exist (frameworks, providers, domains), pick only the relevant reference file(s) and note that choice.
- Safety and fallback: If a skill can't be applied cleanly (missing files, unclear instructions), state the issue, pick the next-best approach, and continue.
