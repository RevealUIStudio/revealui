---
title: "One Runtime, Six Products: The RevealFleet Family"
description: "You do not adopt a framework, you adopt a fleet. RevealUI is the flagship runtime, and five sister products extend it."
visibility: public
status: narrative
audience: user
author: Joshua Vaughn
---

Most tools sell you a library. You install it, wire it into one corner of your app, and move on. RevealUI is built the other way around. It is a runtime that an entire family of products sits on top of, each one solving a problem you hit the moment you start running software for real.

We call the family RevealFleet. RevealUI is the flagship: the agentic business runtime that gives you People, Content, Offers, Payments, and Agents pre-wired into one deployable system. The other five products are the tools we built to operate it, and we ship every one of them.

This post is the map. It is also honest about where each product is, because "shipping" means different things at different stages, and you deserve to know which is which before you build on it.

## How we label maturity

Every product carries one of three status badges. They mean exactly what they say:

- **Beta** -- production-ready code, dogfooded daily, limited real users.
- **Alpha** -- works and ships, development-preview quality, may break.
- **Active (MIT)** -- a released, free, open library, no support guarantees.

No product on this page hides behind a vaguer word than that.

## The flagship: RevealUI

**RevealUI** (Beta) is the foundation everything else builds on. The five primitives, People, Content, Offers, Payments, and Agents, are pre-wired into a single runtime that your team and your AI agents share through one open protocol. Standard Postgres for data, S3-compatible object storage, real-time sync, a typed REST API with an OpenAPI spec, session auth, and feature gating, all in the box.

You can run a real business on the open-source core today. Start here. Add the rest of the fleet as you grow into it.

```bash
npx create-revealui@latest my-app
```

## The five sister products

Each of these came out of operating RevealUI ourselves. We needed them, so we built them, then made them products.

**RevVault** (Beta) is an age-encrypted secret vault. A Rust CLI plus a Tauri desktop app keep your credentials encrypted on hardware you control, never in a vendor dashboard and never as plaintext on disk. It is the canonical secret store for every project in the fleet. There is a whole post on why your secrets do not belong in a `.env` file.

**RevForge** (Beta) is a white-label stamping tool for operators. It generates branded, domain-locked RevealUI trial kits as self-hosted runtime instances, so an agency or platform can hand a customer their own deployment without forking anything by hand.

**RevDev** (Alpha) is a multi-agent IDE harness: a desktop Studio, a terminal Console, and a Node daemon that coordinate AI coding agents across a multi-repo workspace. It speaks to an AI model provider and AI code editors through a shared coordination layer. Alpha means it works and we use it, not that it is bulletproof yet.

**RevCon** (Alpha) is editor config sync. One source of truth for code editor settings, symlinked into every project, so you edit a config once and it propagates fleet-wide.

**RevSkills** (Active, MIT) is a library of Agent Skills: auth flows, schema patterns, test scaffolds, and more, ready to drop into any agent. Free, open, importable.

## Why a fleet instead of one big product

The temptation, building this, was to fold everything into one monolith and call it a platform. We did the opposite on purpose.

Each product is useful on its own. RevVault secures secrets for any project, RevealUI runtime or not. RevSkills drops into any Agent Skills setup. Bundling them would have made each one worse, locked behind a runtime you may not want yet.

So they compose instead of couple. You can take exactly the piece you need today, and the rest is there when you need it. One foundation, six products, no all-or-nothing.

---

*RevealUI is the open runtime for businesses that run their own AI. See the whole RevealFleet lineup and current status at [revealui.com/products](https://revealui.com/products), or start with the runtime: `npx create-revealui`.*
