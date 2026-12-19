---
visibility: internal
status: verified
title: "Marketing Metrics: Pinned Truth"
description: "Single source of truth for every metric, count, and status claim used in the marketing app and public-facing copy. Updated when the code changes; validated by claim-drift CI gate."
category: internal
audience: maintainer
last-verified: 2026-09-30
verified-via: pnpm tsx scripts/validate/claim-drift.ts
---

# Marketing Metrics: Pinned Truth

This doc is the **single source of truth** for every metric, count, package name, license string, and status label that appears in the marketing app (`apps/marketing/`) and in customer-facing copy (`README.md`, `docs/PRO.md`, `packages/mcp/README.md`).

If a number appears in marketing copy, it MUST match the value below. If a value below is wrong, update **here first**, then run `pnpm tsx scripts/validate/claim-drift.ts` to verify the CI gate still passes, then propagate the new value into marketing content in a follow-up commit on the same branch.

**Why this doc exists.** Without it, every page invents its own count (witness the pre-Phase-1 state: Hero said "13 first-party MCP servers", Marketplace said "12", Pricing said "13", blog post 07 said "12 including the adapter base class"). Phase 2 of the marketing-overhaul lane pinned the canonical numbers here so Phase 3 can mechanically propagate them.

---

## 1. Codebase metrics (validated by claim-drift CI gate)

Source: `pnpm tsx scripts/validate/claim-drift.ts` on 2026-09-30 (testFiles 1465).

Current schema and test-file measurements were reconciled on 2026-09-30 for authenticated license operation receipts and the maintained server app registry and API documentation dependency bootstrap regressions. The September source receipt above remains historical provenance.

| Metric | Canonical value | Source of truth (script ref) | Notes |
|---|---|---|---|
| Packages in `packages/` | **33** | `countPackages()`: `.ts`-bearing dir | Includes `@revealui/secrets` (GAP-182). |
| Apps in `apps/` | **6** | `countApps()` | admin / server / docs / marketing / license-signer / rsc-poc (GAP-194 T0 harness). |
| Workspaces (monorepo total) | **40** | `countWorkspaces()` (= 33 packages + 7 apps) | |
| Test files | **1571** | `countTestFiles()`, `*.test.ts` / `*.spec.ts` walking | Marketing copy should say "900+ tests" or quote the exact ground-truth number, never "20,000+" (the stale claim). claim-drift allows site.ts METRICS.testFiles within tolerance 100. |
| UI components in `packages/presentation/` | **68** | `countUIComponents()` | Marketing copy says "68 native React components" or similar. |
| **MCP servers** | **12** | `countMCPServers()`: keys in the `SERVERS` map in `packages/mcp/src/cli.ts` (what `revealui-mcp` launches) | Does not count `adapter.ts` (a base class) or `code-validator.ts` (repo-only, not in the launcher). `server.json` lists 11 and omits knowledge-graph; the launcher is the source of truth. |
| DB tables (Drizzle pgTable) | **128** | `countDbTables()`: `pgTable(` declarations in the product-facing `packages/db/src/schema` tree (excluding `schema/internal`, used by isolated services) | Was 86 (2026-06-22); 93 after GAP-300; 96 on 2026-07-22; 97 after GAP-355 S4-1 `audit_anchors` (2026-07-23); 98 after GAP-260 P4-5 `license_jti_revocations` (2026-07-31); 101 after GAP-448 `kit_fulfillments` (2026-08-02; was 100 after GAP-464 SSO tables); **104** after GAP-256 PR-1 `margin_snapshots` + `account_margin_daily` + `admission_waitlist` (2026-08-09); **114** after the publisher payout and earnings ledger (2026-09-23); **117** after payment attempts, USDC refunds, and disputes (2026-09-23); **120** after governed MCP approval tables (2026-09-24); **123** after scoped budget policies, ledgers, and incidents (2026-09-25); **124** after authenticated license operation receipts (2026-09-30); **128** after the operator-only Studio CRM tables (2026-12-12). `site.ts` METRICS.dbTables is gate-enforced by claim-drift. |
| Access-control enforcement tests | **60** | `countEnforcementTests()`: `it(`/`test(` in `packages/core/src/__tests__/auth/` + `collections/operations/__tests__/access-enforcement.test.ts` | Quoted by the blog, both security attestations (`INFORMATION_SECURITY_POLICY`, `ASSET_INVENTORY`), `LAUNCH-CHECKLIST`, and marketing primitives. Gate-enforced so all surfaces move together. |
| License: MIT packages | **26** | `licenseSplit.mit` | Includes `@revealui/secrets`. |
| License: FSL-1.1-MIT packages | **5** | `licenseSplit.fsl` | @revealui/ai, @revealui/engines, @revealui/harnesses, @revealui/mcp, @revealui/services |
| License: internal/none | **2** | `licenseSplit.internal` | `@revealui/scripts` and `@revealui/apify-actor-governed-run` (private, no public license field). MIT total includes private `@revealui/ts-strada` (Strada Compiler API bridge). |

**Marketing copy rule:** when a number appears, quote it as the canonical value. When a phrase says "more than N" or "N+", use the validated number as N. Don't round, don't approximate, don't add bonus framing like "(plus the adapter)". The validator enforces the bare integer.

## 2. Pricing canonical source

Canonical: `packages/contracts/src/pricing.ts`.
Server fallback (when Stripe unreachable): `apps/server/src/routes/pricing.ts:50-82`. Phase 2.6 adds a vitest that asserts both stay in sync.

### Track A: Subscriptions (monthly)

| Tier | Price | Sites | Users | Agent tasks/mo | API rate (req/min) |
|---|---|---|---|---|---|
| Free | $0 | 1 | 3 | Local AI | 200 |
| Pro | $49 | 5 | 25 | 10,000 | 300 |
| Max | $99 | 15 | 100 | 50,000 | 600 |
| Enterprise | Contact sales / inquire | unlimited | unlimited | unlimited | 1,000 |

### Track B: Agent task credits (one-time)

| Tier | Tasks | Price | Cost per task |
|---|---|---|---|
| Starter | 10,000 | $10 one-time | $0.001/task |
| Standard | 60,000 | $50 one-time | $0.00083/task (17% off Starter) |
| Scale | 350,000 | $250 one-time | $0.00071/task (29% off Starter) |

### Track C: Perpetual licenses (one-time + support)

| Tier | Price | Annual support renewal |
|---|---|---|
| Pro Perpetual | $1,499 | $149/yr |
| Agency Perpetual | not a public catalog SKU | studio SKU on revealuistudio.com |
| Enterprise Perpetual | $42,999 | $3,999/yr |

**Status:** `comingSoon: false` in `packages/contracts/src/pricing.ts` (all three Track C tiers; asserted by `apps/server/src/routes/__tests__/pricing-accuracy.test.ts`). Marketing must NOT label Track C "Coming soon" and must NOT blank the Track C row. Public doors: Pro Perpetual keeps Buy. Agency Perpetual is not a public catalog SKU (studio SKU on revealuistudio.com). Enterprise subscription and Enterprise Perpetual public CTAs are Contact sales / inquire, not a published monthly Enterprise price or Agency catalog SKU. Zero sales is not a hide reason. Live catalog rides the 2026-06-26 Stripe live flip (see §3).

### Track D: Professional Services

| Service | Price | Notes |
|---|---|---|
| Consultation | $300/hr | revealuistudio.com only. Tax $0. Path A default, Path B if asked. |
| Pilot | $3,997 | One site and one receipted action they operate. Includes 1 Adapter and Domain add-on. 100% credit to Launch within 45 days of Pilot start. The $1,500 list is retired. |
| Launch | $14,500 | Architecture stays inside Launch, with a runbook and 30 days of async stabilization. Up to 3 Adapters included. The $7,500 list is retired. |
| Care | $1,997/mo | Ongoing care after Launch. |
| Adapter | $2,497 | One tool category with a runbook that proves the action. Never sold alone. |
| Domain add-on | $297 | Included in Pilot; also a standalone add-on. |

**Status:** Studio SKUs stay on revealuistudio.com only. Do not copy them onto revealui.com. Live `/pricing` CTA is `Book an intro` → Google Calendar appointments. Do not write "Talk to founder" or "Buy now."

Current studio ladder: Consultation $300/hr, Pilot $3,997 (includes 1 Adapter, with Launch credit), Launch $14,500 (up to 3 Adapters), Care $1,997/mo, Adapter $2,497 (never sold alone), and Domain add-on $297.

## 3. Status claims (per locked owner answer Q3: 3-state vocabulary)

| Surface | Allowed labels |
|---|---|
| Marketing site (every page) | `Shipped` / `In flight` / `Planned` |
| Per-product READMEs | Maturity terms OK (`Alpha` / `Beta` / `GA`), a separate axis from shipping status |

### Status of marketing-relevant systems (2026-08-19)

| Feature | Status | Notes |
|---|---|---|
| Stripe live payments | **Live** | `STRIPE_LIVE_MODE` flipped ON 2026-06-26 (owner directive). Charge gate (owner, 2026-08-19): take orders when 24h+7d UX is real. Zero sales is not a hide reason. Leave Pro/Max 7-day trial and Pro Perpetual Buy. Agency Perpetual is not a public catalog SKU (studio SKU on revealuistudio.com). Enterprise subscription and Enterprise Perpetual public doors are Contact sales / inquire, not unattended Fleet boot. Do not list Starter Kit, Fleet-as-SKU, or Agency perpetual on the public catalog. Do not say "accept payments today" and do not claim strangers are buying. Zero paying customers is still true. The retired "live keys in flight" line is false. |
| Dashboard Agent Chat | **Shipped** | Live at admin.revealui.com. |
| Documentation Site | **Shipped** | docs.revealui.com. |
| x402 Agent Payments | **Planned** | `X402_ENABLED=false` default; code-complete but dormant, enabled only by owner directive. Tracked in [revealui#526](https://github.com/RevealUIStudio/revealui/issues/526) section D. |
| MCP Marketplace (third-party publishing) | **Planned** | First-party catalog (13 servers) shipped; third-party publishing + revenue share not built. NO "80/20 revenue share" claims. |
| Perpetual Licenses (Track C) | **Shipped** | `comingSoon: false` in contracts. Marketing `/roadmap` lists Track C under Recently shipped. Live catalog rides the 2026-06-26 Stripe live flip. Public Enterprise Perpetual door is Contact sales; Pro Perpetual Buy stays. Agency Perpetual is not a public catalog SKU. |
| RevealUI Fleet pull-and-run kit | **In flight** | CI pushes `ghcr.io/revealuistudio/revealui-{api,admin,migrate}`. The launched customer pull-and-run kit is not a finished product. Do not say "designed, not built." |
| Visual Editing | **Planned** | Live-preview / edit-session surface ([#1816](https://github.com/RevealUIStudio/revealui/issues/1816)). Not a no-code drag-and-drop builder. |
| Enterprise SSO / SAML | **In flight** | Operator preview on test (OIDC + SAML SP-initiated, Admin UI + routes). Not customer-walked; [#449](https://github.com/RevealUIStudio/revealui/issues/449) still open. Guide: [FORGE_SSO_SETUP.md](./FORGE_SSO_SETUP.md). SCIM is not built. |
| Support / status | **Shipped** | `/support`, `support@revealui.com`, Discussions, `/status`. No ticket desk. |
| Cloudflare adoption | **Planned** | Deferred post-launch per memory. |

## 4. Brand

| Surface | Value |
|---|---|
| Primary brand color (`--rvui-brand`) | `oklch(0.58 0.150 240)` (cobalt-300, dark mode default, AA-lifted 2026-05-19) |
| Light mode brand | `oklch(0.36 0.190 240)` |
| Source-of-truth file | `packages/presentation/src/tokens.css:109-116` (dark) + `:198-206` (light) |
| Memory | `project_fleet_brand_emerald_convergence` (to be renamed post-merge: cobalt landed 2026-05-19) |

Marketing copy may say "cobalt" (or "Electric Verdigris") descriptively but the token name is `--rvui-brand`. Do NOT introduce new color variables in marketing CSS. Consume the token via Tailwind config + `@revealui/presentation` import.

## 5. Fleet product roster (per locked Q3 vocabulary)

| Product | Marketing-site label | Per-product maturity (READMEs) | Notes for marketing |
|---|---|---|---|
| RevealUI | Shipped | Beta (no paying users yet) | The core runtime |
| RevDev | Shipped (Studio + Console + Daemon all shipping) | Alpha | Dev harness; dogfooded via studio-dogfood lane |
| RevVault | Shipped | Beta (MIT CLI + Pro desktop app) | Secret management |
| RevForge | In flight | Alpha (operator-only kit tool, private preview) | No public GitHub: `https://github.com/RevealUIStudio/revforge` 404s (verified 2026-08-19). Customer runtime is in-tree `docker-compose.forge.yml` + GHCR. `COPY-DEP-FLEET-DOCKER-IMAGES` still `waiting`. |
| RevCon | Shipped | Alpha (MIT) | Editor config sync |
| RevSkills | Shipped | Active (MIT) | Agent Skills library (Claude, Grok, Cursor, OpenCode, VS Code) |

Customer Fleet kits are NOT fleet products. They are per-customer instances produced via RevForge.

## 6. Open-weight inference defaults (per memory)

Canonical defaults (when "open-model AI" is mentioned in marketing): Nemotron-3-nano (default), Nemotron-3-omni, Gemma 3/4 (via Ubuntu Inference Snaps; US-origin allowlist); Phi-4-mini and other US open weights via Ollama.

**Hard rule per memory `project_suite_roadmap`:** Anthropic SDK is NEVER imported by RevealUI runtime code. Marketing copy may say "Claude / Anthropic" as one of the supported model providers (the Claude API integration runs out-of-band) but never as the default. Default is open-weight.

## 7. Brand language guardrails (per `brand-naming.md` + locked Q1)

- **RevealUI** = the framework/runtime (customer-facing).
- **RevealFleet** = the umbrella product family (8 active products).
- **`RevForge`** = the operator kit tool (NOT bare `Forge`).
- **"Studio"** alone is ambiguous (collides with RevDev Studio app + RevealUI Studio agency); always qualify as "RevealUI Studio" or "RevDev Studio."
- **Positioning (Q1 lock-in):** `shifts.md` primary + secondary:
  - "The OSS business runtime where your agents are first-class users."
  - "Auth, billing, content, and AI primitives, governed by one policy, audited by hash-chained logs, owned by you. From `npx create-revealui` to first paying customer in a weekend."

## 8. Voice rules (defined in the private coordination hub)

Five testable rules. Phase 5 audits every page against these:

1. **Lead with what ships today.** Every page's first sentence under H1 names a capability with a verifiable artifact.
2. **Specifics over adjectives.** "Fast" → "12 launchable MCP servers." "Secure" → "Ed25519-signed license JWTs."
3. **Identify the reader by their stack, not job title.**
4. **Surface the trade-off, don't bury it.** "Three yeses and one no" pattern.
5. **No marketing-speak, no emojis, no exclamation points.** Banned adjective table in `voice-and-headline-rules.md` §1.

## 9. How to update this doc

1. Make the underlying code change (add a package, ship an MCP server, etc.).
2. Run `pnpm tsx scripts/validate/claim-drift.ts`: confirm the new actual values.
3. Update this doc with the new canonical numbers.
4. Run the validator again: confirm `Claims scanned: N, Mismatches: 0`.
5. If marketing copy needs updating, do so in a follow-up commit on the same PR (mechanical find-and-replace).
6. Update `last-verified` field in frontmatter.

## 10. Drift report convention

When this doc disagrees with marketing copy, file a `gh issue` titled `marketing-drift: <metric> says <X> on <surface>, MARKETING_METRICS.md says <Y>`. Tag with `area:marketing` + `kind:drift`. Phase 6 of the marketing-overhaul lane wires the claim-drift CI gate to also cover `apps/marketing/app/content/*.ts` so this drift is caught automatically.

---

**Related references:**
- Lane plans, voice rules, positioning shifts, and brand naming are maintained in the private coordination hub.
- Validator source: `scripts/validate/claim-drift.ts`
- Pricing canonical: `packages/contracts/src/pricing.ts`
- Brand tokens: `packages/presentation/src/tokens.css`
