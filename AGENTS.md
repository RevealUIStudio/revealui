---
title: "RevealUI"
description: "RevealUI is the agentic business runtime. People, content, offers, payments, and agents - pre-wired, open source, and ready to deploy."
visibility: public
status: verified
audience: agent
---

> **Native project manager:** open [`.revealui/manager.json`](.revealui/manager.json) first.
> Shared policy lives in the configured [`.revealui/content/`](.revealui/content/) tree. Package definitions generate owned files; project canonical rules remain project sources. Refresh with `revealui-harnesses manager materialize`.
> Only adapters explicitly selected in the manager participate in delivery. Native policy and skill discovery use `.revealui`; optional vendor trees are generated consumers.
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

- React 19, Next.js 16, Node 24, TypeScript 7.1 Beta
- Hono (REST API with OpenAPI), Drizzle ORM (NeonDB)
- Stripe (payments), Tailwind CSS v4, Lexical (rich text), ElectricSQL (sync)
- pnpm 10, Turborepo, Biome 2, Vitest 4

## Discovery URLs

| Endpoint | URL |
|----------|-----|
| REST API | `https://api.revealui.com` |
| OpenAPI spec | `https://api.revealui.com/openapi.json` |
| Swagger UI | `https://api.revealui.com/docs` |
| A2A Agent Card | `https://api.revealui.com/.well-known/agent.json` |
| Documentation | `https://docs.revealui.com` |

## MCP Servers

14 MCP servers ship with RevealUI — ground-truth count from `packages/mcp/src/servers/`, enforced by `pnpm validate:claims`:

**External integrations:** Stripe, Neon, Vercel, Playwright (the Supabase MCP adapter was removed; agent database tooling uses Neon MCP — see `docs/ARCHITECTURE.md`)
**Developer tools:** Code Validator, Contracts Introspection, RevealUI Docs, Next.js DevTools
**RevealUI-native:** Content, Email, Memory, Knowledge Graph, Stripe-RevealUI
**Adapter framework:** (shared across the above)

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

---

## Skills

A skill is a set of instructions stored in a `SKILL.md` file. Use the maintained catalog to find its canonical identity, description, source and path.

### Available skills

Run `revealui-harnesses skills list --json --project .` using the installed package. The catalog reports delivered native content and package definitions; inspect the reported source and file before use. A listed definition does not establish workflow invocation or recovery capability. Missing delivery requires repair through the manager owner.

### How to use skills

- Discovery: The manager catalog supplies canonical skill IDs, sources and paths. Read delivered skill bodies at their reported paths.
- Trigger rules: If the user names a skill (with `$SkillName` or plain text) OR the task clearly matches a skill's description shown above, you must use that skill for that turn. Multiple mentions mean use them all. Do not carry skills across turns unless re-mentioned.
- Missing/blocked: If a named skill is absent or its delivered path cannot be read, report the missing capability. Do not substitute a vendor-home or source-checkout copy.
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
