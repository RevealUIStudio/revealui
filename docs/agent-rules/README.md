---
title: "Agent Rules"
description: "Tool-agnostic convention files for AI-assisted development in the RevealUI monorepo."
visibility: internal
status: verified
audience: agent
---

Tool-agnostic convention files for AI-assisted development in the RevealUI monorepo.

## What This Is

These files are reference documentation for RevealUI's coding conventions, safety rules, and architectural boundaries. Active project policy is selected by `.revealui/manager.json` and delivered under its configured content root.

## How AI Tools Consume These Files

| Consumer | Integration |
|------|-------------|
| **Native RevealUI and RevDev** | Read the project manager's canonical content and shared skill catalog |
| **Explicitly selected vendor adapters** | Consume manager-generated projections of the same sources |
| **Documentation readers** | Use these notes alongside current manager policy; these files do not create an independent runtime policy tree |

## Files

| File | Covers |
|------|--------|
| `conventions.md` | TypeScript, ES Modules, git identity, parameterization |
| `monorepo.md` | Workspace protocol, turborepo, package conventions, publishing |
| `database-boundaries.md` | Database dependency and schema ownership reference |
| `tailwind-v4.md` | v4 syntax gotchas, migration notes, shared config |
| `testing.md` | Vitest, React Testing Library, Pro/OSS boundary, gate triage |
| `biome.md` | Linting, formatting, suppression protocol |
| `unused-declarations.md` | 5-step decision tree for unused variables/imports |
| `safety.md` | Credential guards, path restrictions, .env rules |
| `feature-gating.md` | Pro/OSS tier boundaries, `isLicensed` patterns |
| `test-prompts.md` | Cross-tool validation prompts |
| `evaluation-log.md` | Pass/fail tracking template |

## Updating Conventions

When a convention changes:

1. Update its owning package definition under `packages/harnesses/src/content/definitions/`, or its project canonical rule under the configured manager content root.
2. Regenerate selected consumers with `revealui-harnesses manager materialize`. Existing unowned files require an explicit reviewed ownership transition.
3. Update these reference notes when their explanation changes.
4. Run `revealui-harnesses manager check` and the relevant maintained validation. Never edit an adapter projection as an independent policy source.

See [native project ownership](../HARNESS_PROTOCOL.md#native-project-ownership) for the review and interrupted-publication contract.
