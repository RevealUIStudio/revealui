---
title: "What Works Today"
description: "This page is an honest account of what RevealUI can and can't do right now."
visibility: public
status: verified
audience: user
---

> Last verified: 2026-09-16

This page is an honest account of what RevealUI can and can't do right now.
If you're evaluating RevealUI for a project, read this before the marketing page.

---

## What works (high confidence)

These features are built, tested, and we'd bet money on them.

### Admin engine
Full content management engine with collections, access control, hooks, field types,
and a REST API. The heart of RevealUI and the most mature part of the codebase.

### UI component library
**68 native React components in `@revealui/presentation`** (plus admin and rich-text UI in `@revealui/core`), built on Tailwind CSS v4. No external UI dependencies (no Radix, no Headless UI, no shadcn). Just React hooks, clsx, and CVA. Buttons, forms, modals, tables, toasts, navigation, data display, and layout primitives.

### Database schema
**124 PostgreSQL tables** with Drizzle ORM, **111 CHECK constraints** enforced at the database level. NeonDB is the sole primary database (REST, agent memories, and RAG via pgvector on Neon). Supabase is not an internal datastore (ADR `2026-05-01-supabase-removal`); the customer-facing Supabase MCP adapter was removed (use Neon MCP). ElectricSQL is an optional sync layer (off by default).

### Rich text editing
Lexical-based rich text editor with custom nodes, serialization, and a plugin system.
Integrated into the admin content management flow.

### Real-time sync (optional)
ElectricSQL integration for real-time data synchronization. Proxy, auth, and shapes
have been verified working between Fly and NeonDB. Off by default — opt-in via env vars when you want it.

### CLI scaffolding
**`create-revealui` published to npm at v0.5.26**. `@revealui/cli` is at v0.9.13. Bootstraps a new RevealUI project with working config, database setup, and development server.

### CI and code quality
3-phase CI gate (lint, typecheck, test, build) with an extensive test suite across
unit, integration, and E2E layers. CodeQL and Gitleaks in CI. Biome for linting and formatting (no ESLint/Prettier). Pre-push gate on protected branches. The marketing site also runs a claim-drift gate that hard-fails on aspirational copy without qualifiers.

---

## What works (medium confidence)

These features are built and tested but have not been verified with real users or
real production traffic. The code exists and passes tests, but edge cases may surface
under real-world conditions.

### Authentication
Session-based auth (no JWT for user-facing auth, per [ADR-004](./architecture/ADR-004-session-only-auth.md)) with bcrypt (12 rounds), brute-force protection (database-backed), and rate limiting (database-backed). Password reset flow with email delivery via Gmail API. OAuth scaffolded for GitHub / Google / Vercel.
**Not yet tested with paying users.**

### Stripe payments
Webhook handlers for `checkout.session.completed`, `customer.subscription.updated`, license key generation, revocation tracking, and a DB-backed circuit breaker. **Stripe live mode is ON in production** (flipped 2026-06-26 after the internal billing-readiness audit closed). The full subscription lifecycle (signup to cancel to refund) was exercised end-to-end in test mode before the flip.

### REST API
Hono-based API with OpenAPI spec generation, Swagger docs, authentication middleware,
rate limiting, CSRF protection, and route handlers across `apps/server/src/routes`. Serves the admin dashboard. Deployed to `api.revealui.com`. **Has not handled production traffic from paying users.**

### AI agent system
LLM provider abstraction (default: Ollama; opt-in: Groq, HuggingFace, OpenAI-compatible), CRDT-based memory (`WorkingMemory`, `EpisodicMemory`, `SemanticMemory`, `ProceduralMemory`), tool registry, streaming runtime, and orchestration layer. Embeddings default to Ollama `nomic-embed-text` (768 dim). Pro packages (`@revealui/ai`, `@revealui/engines`, `@revealui/harnesses`, `@revealui/mcp`, `@revealui/services`) are Fair Source / FSL-1.1-MIT.
**Hosted BYOK was walked once on production** (2026-08-18, entitled Pro, Groq key, Send Task + Watch live returned a real model reply). That is a single operator walk, not a paying-customer load test. Local/open-weight remains the default. Platform-billed inference is not this surface.

### Security
RBAC + ABAC policy engine (50+ enforcement tests), AES-256-GCM encryption,
Content Security Policy headers, CORS, HSTS, rate limiting, webhook rate limiting, audit-log framework, and GDPR compliance utilities (consent, deletion, export, anonymization).
**Security has been audited internally multiple times. A professional penetration test is on the pre-launch checklist; KEK rotation tooling ships in `scripts/security/rotate-kek.ts` (zero-downtime dual-key path).**

### License enforcement
JWT-based licensing (EdDSA/Ed25519, server-side only — distinct from user-facing auth which is session-only) with tier checks (free / pro / max / enterprise), feature gating, grace periods (3-day subscription, 30-day perpetual, 7-day infrastructure), and revocation via DB status checks. Perpetual and subscription models supported.
**License generation and enforcement work in tests. Not yet tested with paying customers.**

### Knowledge Graph
`@revealui/knowledge-graph` is a first-class Electric+CRDT contract surface (`revkg` CLI). Honest naming is correct in runtime, docs, and admin. It is **not** a Studio cash SKU and is not sold as Fleet KG on public pricing (Consultation / Pilot / Launch stay the Studio ladder). Admin / licensed **RevMind** can export 2D diagrams from the graph (`POST /api/kg/diagram`, Mermaid SoT). That is architecture from the knowledge graph. It is **not** a public Architecture SKU.

### Fleet runtime images (GHCR)
`ghcr.io/revealuistudio/revealui-api:latest`, `revealui-admin:latest`, and `revealui-migrate:latest` are published. Re-verified 2026-08-17: the GHCR anonymous token endpoint plus an OCI index GET returns HTTP 200 for those tags. A bare curl of the manifest URL without that token is 401 (GHCR default). RevForge stamps those tags. A stamped kit still needs a license JWT and operator env. This is not a sold customer walk.

---

## What doesn't work yet

Honest list of things that are not done, not deployed, or not verified.

- **Zero paying customers.** Pre-launch posture. The admin account exists for the studio's own use.
- **Marketing site is live but external traffic is near-zero.** Deployed at [revealui.com](https://revealui.com); near-zero outside-the-team traffic to date.
- **Docs site is live but external traffic is near-zero.** Deployed at [docs.revealui.com](https://docs.revealui.com); same caveat.
- **No managed hosting service.** RevealUI Studio's own marketing site runs on Vercel; we do not (today) offer to host customer instances. Self-host (Vercel, Cloudflare, Fly, Hetzner, Docker, Fleet kit) is the path. Vercel and Cloudflare are friendly deploy targets, not competitors.
- **Stripe live mode is ON in production** (flipped 2026-06-26 after the billing-readiness audit closed).
- **REVEALUI_KEK rotation tooling ships** (`scripts/security/rotate-kek.ts`) — zero-downtime dual-key rotation; see the credential-rotation runbook.
- **Support exists. A ticket desk does not.** Email [support@revealui.com](mailto:support@revealui.com), the [/support](https://revealui.com/support) page, and [GitHub Discussions](https://github.com/RevealUIStudio/revealui/discussions) are public. There is no customer ticketing product.
- **Status is public.** Marketing footer links to [/status](https://revealui.com/status). The Upptime page is at [RevealUIStudio.github.io/status](https://RevealUIStudio.github.io/status).
- **Terms of Service and Privacy Policy are live, but not yet lawyer-reviewed.** Drafted in good faith by RevealUI Studio and published at [/terms](https://revealui.com/terms) and [/privacy](https://revealui.com/privacy). Each page carries an explicit "draft pending counsel review" banner — we disclose this rather than hide it. Counsel review is scheduled post-first-revenue. Subscription prices are referenced as "published at /pricing at the time of purchase" rather than hardcoded, so the pricing page is the single source of truth.
- **No SOC2 or ISO 27001.** Security certifications are planned for Phase 6, not current.
- **MCP marketplace is preview, not live.** Publish/list/invoke/onboard endpoints are wired; third-party developer payouts are not fully shipped yet.
- **Enterprise SSO (OIDC + SAML SP-initiated) is operator preview on test**,
  not customer-walked. Code exists under the Enterprise `sso` feature gate
  (Admin settings, server routes, pure validation). [#449](https://github.com/RevealUIStudio/revealui/issues/449)
  is still open. Operator guide: [FORGE_SSO_SETUP.md](./FORGE_SSO_SETUP.md).
  **SCIM is not built** (still a non-goal of the SSO MVP).
- **No dunning logic.** Best-practice guidance only.
- **No Prompts collection.** Live admin collections today: Users, Tenants, Pages, Posts, Products, Media, Orders, Conversations, Categories, Tags, Contents, Events, Info, Videos, Prices, Subscriptions (tables + `allCollections` as of [#2895](https://github.com/RevealUIStudio/revealui/pull/2895)). Cards / Heros / Banners / Layouts are not collections.
- **Do not claim as live until walked:** PTY output, hypervisor spawn, RevMarket-exec, x402 payments, skill injection from the `REVEALUI_AI_SKILLS` flag alone. x402 remains off by default (`X402_ENABLED`). Terminal WS forwards input/resize only; PTY output is not implemented. RevMarket sandbox stubs fail closed (preview) and do not fake a successful skill run. `REVEALUI_AI_SKILLS=1` loads a catalog + provider; the flag alone does not inject skills.

---

## Numbers

| Metric | Value | Verified |
|--------|-------|----------|
| Workspaces (apps + packages) | 40 | Yes |
| Apps | 7 (`admin`, `server`, `docs`, `marketing`, `license-signer`, `rsc-poc`, `review-controller`) | Yes |
| OSS packages (MIT) | 26 | Yes |
| Pro packages (FSL-1.1-MIT) | 5 (`ai`, `engines`, `harnesses`, `mcp`, `services`) | Yes |
| Internal packages | 2 (`@revealui/scripts`, `@revealui/apify-actor-governed-run`) | Yes |
| UI components | 68 in `@revealui/presentation` | Yes |
| Database tables | 124 | Yes (`countDbTables` in `@revealui/claim-gates`) |
| CHECK constraints | 111 | Yes (`countCheckConstraints` in `@revealui/claim-gates`) |
| MCP servers | 14 | Yes (run `ls packages/mcp/src/servers/*.ts` and count non-`_` files) |
| Test cases | run `pnpm test` for current count | Reproducible |
| Test files | run `find . -name "*.test.ts*" -not -path "*/node_modules/*"` | Reproducible |
| API route files | run `find apps/server/src/routes -name '*.ts' -not -name '*.test.ts' \| wc -l` | Reproducible |
| Real production users | 0 | Yes |

> Counting rules (enforced in CI by `pnpm validate:claims`, canonical values in `apps/marketing/app/content/site.ts` `METRICS`): **UI components** counts `.tsx` files in `packages/presentation/src/components/` excluding `_`-prefixed helpers. **MCP servers** counts `.ts` files in `packages/mcp/src/servers/` excluding `index*` and `_`-prefixed helpers, and includes the `adapter.ts` framework module (14). **Workspaces** counts `packages/*` plus `apps/*` that carry a `package.json` (33 + 7 = 40). `license-signer`, `rsc-poc`, and the isolated `review-controller` are in-tree apps, not customer-facing products. **Database tables** counts product-schema `pgTable(` CallExpressions; **CHECK constraints** counts product-schema `check(` CallExpressions; isolated service schemas under `schema/internal` are excluded; the **license split** is read from each `packages/*/package.json` `license` field.

---

## How to verify

RevealUI is open source (MIT for OSS packages, FSL-1.1-MIT → MIT-after-2-years for Pro packages). Every claim on this page can be verified:

```bash
git clone https://github.com/RevealUIStudio/revealui
cd revealui
pnpm install
pnpm gate                # Run the full CI gate locally
pnpm test                # Run the full test suite
pnpm typecheck:all       # Typecheck all 40 workspaces
pnpm validate:claims     # Run the marketing/docs claim-drift gate
```

If something on this page doesn't match what you see in the code, file an issue.
