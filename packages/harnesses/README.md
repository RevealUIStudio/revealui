---
title: "@revealui/harnesses"
description: "AI harness coordination for RevealUI - enables multiple AI coding tools to work on the same codebase safely and in parallel."
visibility: public
status: verified
audience: user
---

# @revealui/harnesses

> **Commercial package**  -  requires a [RevealUI Pro license](https://revealui.com/pro). Free to install and evaluate; a license key is required for production use.


AI harness coordination for RevealUI  -  enables multiple AI coding tools to work on the same codebase safely and in parallel.

## Features

- **Multi-Harness Coordination**: Cursor, OpenCode, and RevealUI agent adapters with conflict detection; Claude Code / VS Code via hooks and content generators
- **Workboard Protocol**: Native `.revealui/workboard.md` for recorded sessions and file reservations
- **Auto-Detection**: Discovers installed harnesses via PATH and running processes
- **Config Sync**: Portable config backup to external drives (DevPod/LTS)
- **Session Identity**: Detects parent environment (Zed, Cursor, terminal) via process chain

The JSON-RPC coordination runtime (the daemon that serves `session.*`, `mail.*`,
`files.*`, `tasks.*`, `events.*` over `~/.local/share/revealui/harness.sock`)
lives in the RevDev daemon, not in this package — see the daemon-ownership ADR
(2026-07-25). This package is the CLI, the content-definition layer, and the
`./gates` module that a fail-closed merge-authorization dependency in the
private repo consumes.

## Architecture

```
packages/harnesses/src/
├── adapters/       # AI tool adapters (Claude Code, Copilot, OpenCode, Cursor) — incubating
├── config/         # Config path resolution and SSD sync
├── content/        # Canonical rules/commands/agents/skills + generators
├── gates/          # CI guardrails (guardrail-2 verdict parser, doc-currency shared rules)
├── manager/        # .revealui project manager (equal vendor adapters)
├── detection/      # Auto-detect installed/running harnesses — incubating
├── registry/       # Lifecycle management of adapters — incubating
├── server/         # inference-service.ts only (in-process; no HTTP/socket server here)
├── types/          # HarnessAdapter contract, commands, events
├── workboard/      # Multi-agent workboard primitives — incubating
└── cli.ts          # CLI + RPC client (dispatches to the RevDev daemon's socket)
```

## Native metadata and coordination

`coordinate --project <path>` reads `<path>/.revealui/workboard.md`. Missing or
unavailable native coordination returns an error. Recorded agents are advisory;
their absence does not prove that a checkout has no active execution.

Workboard and temp-registry writers use a retained kernel lock and durable atomic
replacement. This Linux backend requires `/usr/bin/flock` and an owned parent
directory that is not writable by other users. `acquireLock` returns an opaque
handle or `null` on timeout; pass that exact handle to `releaseLock`. Lock files
remain in place. Old PID lock records fail closed and require a maintained,
reviewed cutover with verified quiescence before activation. Do not unlink or
steal them. This contract coordinates metadata writers; it grants no artifact
or checkout deletion rights.

The native temp registry lives at `~/.local/share/revealui/tmp-scripts/manifest.json`.
Reads never import another store or modify state. Invalid and unavailable state
is an error. `updateManifest` serializes synchronous metadata transactions;
`saveManifest` accepts a loaded object and rejects concurrent-update conflicts.

External path registration records provenance only. `tmpscript confirm` records
observed absence with an explicit receipt that no deletion or validation was
performed. Recorded validation commands are never executed. `sweep` retains
occupied or uncertain paths and their evidence, returning a nonzero status for those holds (`packages/harnesses/src/tmpscript/cli.ts:115`).
It never deletes files or prunes records because of age. Managed
artifact disposal still requires the artifact owner's custody API; path records
cannot substitute for that authority.

## Project manager (`.revealui`)

All vendors (Claude, Grok, Cursor, OpenCode, VS Code, native agent) are **equal
adapters**. Shared policy is not owned by any vendor home.

| Layer | Role |
|-------|------|
| Package definitions (`src/content/definitions`) | Build-time SSOT |
| **`.revealui/`** (`manager.json` + `content/`) | On-disk project manager |
| `.claude` / `.cursor` / `.opencode` | Thin vendor adapter stubs |
| `~/.grok` | Grok vendor cache (auth/sessions/UI). Hooks are deployed by RevKit `rfg`, not hand-copied. |

```bash
# Write manager.json, native content, and the selected adapter surfaces
pnpm exec revealui-harnesses manager materialize
# writes: .revealui/manager.json + native content + selected adapter delivery

# Verify manager present and valid
pnpm exec revealui-harnesses manager check

# Content only — default generator is the manager tree (not a vendor fork)
pnpm exec revealui-harnesses content sync
# equivalent:
pnpm exec revealui-harnesses content sync --generator revealui

# Definition ↔ committed generator snapshot (CI lock, GAP-406)
pnpm --filter @revealui/harnesses content:snapshot:check
# After editing content/definitions/**, refresh hashes:
pnpm --filter @revealui/harnesses content:snapshot:write
# Local disk vs definitions (when .revealui/content exists):
pnpm exec revealui-harnesses content diff --check
```

`content sync` without `--generator` uses `DEFAULT_CONTENT_GENERATOR_ID`
(`revealui`). That generator emits into **`.revealui/content/`** (the manager
tree). Vendor trees stay adapters; do not full-copy hardlines into `~/.claude`
or `~/.grok`.

Committed SHA-256 locks live in `content-snapshots/<generatorId>.json`. Unit
tests and the local CI gate fail when definitions change without refreshing
those files in the same PR.

New manager configurations select `revealui-agent`, `revdev`, and `codex`.
Persisted `adapters` selections are authoritative; optional vendor adapters must
be explicitly selected. The manager records content ownership in `.revealui/manager.json` as `generatedFiles` (`packages/harnesses/src/manager/schema.ts:167`).
Matching unowned files are preserved rather than adopted.
An interrupted publication remains explicitly incomplete and can resume only the
same source/configuration plan. Retired owned resources are retained and reported
for their disposal owner.

The native generator ID is `revealui`; the former native generator name is no
longer registered. Explicit vendor adapter IDs are separate from generator IDs.
`content sync` uses the same ownership checks and publication as the manager.
Setup pointers, managed instruction blocks, and selected MCP configuration are
preflighted with content before publication. The shared pending record spans
adapter delivery; readiness stays unavailable until the entire plan completes.
The former direct `content pull` writer is retired and refuses before network or
filesystem effects. Deliver reviewed package definitions through the manager.

Portable workflow delivery uses `skillBundles` entries for `revealui-doctor`,
`revealui-recover`, and `revealui-checkpoint`. Each entry pins `repository` to
`revskills`, a full Git `revision`, and the SHA-256 of every file in the canonical
skill tree, including `SKILL.md` and supporting resources. Materialization accepts
`--revskills <source>` as an explicit build input and verifies the revision,
committed closure, working files, and hashes. It delivers those exact bytes to
the configured content root and selected `.agents/skills` surface. Catalog and
manager checks use the delivered files and need no source checkout or vendor home.
Runtime `skills` commands reject `--revskills`.

Delivery and dry-run preparation do not establish native execution custody,
checkpoint persistence, private session discovery, or runtime activation. The
coding-tool filesystem boundary and maintained checkpoint owner require their
separate acceptance before those capabilities can be claimed.

## CLI

```bash
# List available harnesses (dispatches to the RevDev daemon's socket)
revealui-harnesses status

# Sync harness config to/from SSD
revealui-harnesses sync claude-code push

# Print workboard state
revealui-harnesses coordinate

# Project manager (equal vendors)
revealui-harnesses manager materialize
revealui-harnesses manager check
revealui-harnesses content sync
```

## Usage

### Workboard Coordination

```typescript
import { WorkboardManager, deriveSessionId } from '@revealui/harnesses/workboard'

const manager = new WorkboardManager('/path/to/repo/.revealui/workboard.md')
const state = await manager.read()

// Register session
const sessionId = deriveSessionId('zed', state.agents.map((a) => a.id))
await manager.registerSession({
  id: sessionId,
  env: 'Zed/WSL',
  task: 'implementing feature X',
  files: ['src/feature.ts'],
})
```

### Remote Gateway (HTTP)

Remote HTTP access lives in **`@revdev/daemon`**, not this package.

- Implementation: `revdev/packages/daemon/src/http-gateway.ts` (revdev#328)
- SSE ownership tickets: revdev#329
- Opt-in: set daemon `httpPort` (default `0` = off)
- Studio pairing: Settings → connection tab (`pairWithDaemon`)

The harnesses-side gateway twin and PGlite `DaemonStore` were deleted after the
port landed (GAP-421 residual, 2026-07-29). Do not re-introduce a second HTTP
server in this package.

## Exports

| Subpath | Contents |
|---------|----------|
| `@revealui/harnesses` | Full API: adapters, registry, detection, config, protocol, inference service |
| `@revealui/harnesses/types` | Type definitions: HarnessAdapter, commands, events, capabilities |
| `@revealui/harnesses/workboard` | WorkboardManager, deriveSessionId, detectSessionType, file-locking |
| `@revealui/harnesses/content` | Content definitions, manifest builders, generators (`DEFAULT_CONTENT_GENERATOR_ID` → manager tree) |
| `@revealui/harnesses/manager` | Project manager schema, materialize, check (`.revealui`) |

Protocol adapter types, config generators, and the event normalizer are re-exported from the root `@revealui/harnesses` entry only (`packages/harnesses/src/index.ts:1`). The dedicated `@revealui/harnesses/protocol` and `@revealui/harnesses/storage` subpaths were removed (GAP-421; `packages/harnesses/package.json` exports map).

## Development

```bash
# Run tests
pnpm --filter @revealui/harnesses test

# Type check
pnpm --filter @revealui/harnesses typecheck

# Build
pnpm --filter @revealui/harnesses build
```

## Related Documentation

- [Coordination Rules](../../.revealui/content/rules/coordination.md)  -  Multi-instance protocol
- [Architecture Guide](../../docs/ARCHITECTURE.md)  -  System architecture
- [RevCon](https://github.com/RevealUIStudio/revcon)  -  Editor config sync across agents (separate fleet repo)

## License

FSL-1.1-MIT (Fair Source — converts to MIT after 2 years). See [LICENSE](../../LICENSE).


### Assess a native workflow before execution

`skills invoke revealui-doctor --dry-run --project <dir>` reads the actual skill and returns
its path, body SHA-256, declared tools, and an unverified preparation. It does not
run a model or tools. Read the skill and any referenced resources; verify the
required inputs, requested result, destination, effects, and acceptance criteria.
Descriptions help discovery; they do not establish suitability.

Supply `--assessment <json-file>` for execution. The assessment contains
`skillSha256`, `desiredResult`, `outputDestination`, `inputsVerified`, `verdict`
(`suitable`, `partial`, or `unsuitable`), `limitations`, and `authorizedTools`
(`Read`, `Grep`, `Glob` as applicable). Shell and unsupported tool declarations
are rejected. Execution rejects missing,
malformed, unsuitable, stale assessments, partial assessments without limitations,
and declared tools absent from the authorized list. The SHA binds the skill body;
referenced resources still require caller review. Authorization remains bounded
by owner policies. Actual native execution remains unaccepted until the coding
tool filesystem and per-invocation custody boundary is repaired and verified.

Results distinguish `executionStatus`, completed and successful tool counts,
`suitability`, and `outputValidation`. `ran` means execution started; it is not
proof of task success. CLI output remains unverified until a reviewer checks the
requested report and evidence. API callers may supply `validateOutput` to validate
their output contract; a passing shape check does not prove the report's claims.
