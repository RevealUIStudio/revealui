# `.revealui` — native project manager

This directory is the **RevealUI project manager**. Its configuration selects the adapters that participate in delivery. Native consumers read the configured content tree; optional vendor adapters reference the same policy with equal rank.

The maintained ownership, review and recovery contract is documented in
[Harness Protocol](../docs/HARNESS_PROTOCOL.md#native-project-ownership).

## Quality over speed (standing order)

**Quality is always the primary metric** for code, config, and documentation.
Concurrent sessions, cheaper inference, and faster hardware may arrive later;
rushed dual-home shortcuts and unproven docs do not get a pass. Prefer a smaller
correct slice over a larger weak one. Full bar: content rule \`quality-over-speed\`
(from \`@revealui/harnesses\`).

## Authority

| Layer | Role |
|-------|------|
| `@revealui/harnesses` package definitions | Sources for package-owned rules, skills, commands and agents |
| **`.revealui/` (this tree)** | Project configuration, canonical project rules and recorded generated ownership |
| Explicitly selected adapters | Generated consumers of the native manager |

## Layout

```text
.revealui/
  manager.json          # selections, contentRoot, project metadata, ownership, pinned bundles
  content/              # project canonical rules and package-owned generated content
  adapters/             # optional vendor notes (e.g. grok.md)
  code-standards.json   # code validator standards
  templates/            # package.json script templates
  vscode-plugin/        # VS Code agent plugin (already under manager)
  README.md             # this file
```

## Commands

```bash
# Materialize configured native content and selected adapters
pnpm exec revealui-harnesses manager materialize

# Verify configuration, generated content and complete publication
pnpm exec revealui-harnesses manager check

# Generate content only (into .revealui/content)
pnpm exec revealui-harnesses content sync --generator revealui

# Discover delivered native skills and package definitions
pnpm exec revealui-harnesses skills list --json --project .
```

## What adapters must do

1. Open **`manager.json`** when entering the project.
2. Read shared policy from the configured **`contentRoot`**. Edit package definitions for package-owned output, or the preserved project canonical source for project rules. Regenerate selected adapters through the manager.
3. Use **tracker.path** for day-to-day free surfaces (fleet: `docs/TRACKER.md`).
4. Product I/O via **RevealUI MCP** (token from revvault / `rfg`) — not vendor side channels.
5. Discover skills through the shared manager catalog. A definition entry alone does not prove delivered resources or invocation capability.

## Machine vs project

| Root | Role |
|------|------|
| `./.revealui` | **This** manager (project) |
| `~/.revealui` | Operator secrets (revvault) + harness config backup — not product policy |

## Related

- GAP-406 (adapter-only + manager)  
- ADR `2026-07-21-harness-policy-runtime-launch-planes`  
- ADR `2026-07-22-single-fleet-tracker`
