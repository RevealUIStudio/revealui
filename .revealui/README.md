# `.revealui` — first-party project manager

This directory is the **RevealUI project manager**. Start with this first-party tree. Native RevealUI consumers use it directly. Third-party vendors, including Claude, Grok, Codex, Cursor, OpenCode, and VS Code, receive configured projections where a maintained adapter supports them. Vendor directories never own shared policy.

## Quality over speed (standing order)

**Quality is always the primary metric** for code, config, and documentation.
Concurrent sessions, cheaper inference, and faster hardware may arrive later;
rushed dual-home shortcuts and unproven docs do not get a pass. Prefer a smaller
correct slice over a larger weak one. Full bar: content rule \`quality-over-speed\`
(from \`@revealui/harnesses\`).

## Authority

| Layer | Role |
|-------|------|
| `@revealui/harnesses` package definitions | Build-time SSOT for rules/skills/commands/agents |
| **`.revealui/` (this tree)** | On-disk manager for the project |
| `.claude` / `.cursor` / `.opencode` / `~/.grok` | Thin adapter stubs or machine prefs only |

## Layout

```text
.revealui/
  manager.json          # adapters[], contentRoot, tracker path, mcp config path
  content/              # generated rules, commands, agents, skills
  adapters/             # optional vendor notes (e.g. grok.md)
  code-standards.json   # code validator standards
  skills/               # committed skill pack (may merge with content/ over time)
  templates/            # package.json script templates
  vscode-plugin/        # VS Code agent plugin (already under manager)
  README.md             # this file
```

## Commands

```bash
# Write manager.json + generate content/ + configured third-party adapter stubs
pnpm exec revealui-harnesses manager materialize

# Verify manager present
pnpm exec revealui-harnesses manager check

# Generate content only (into .revealui/content)
pnpm exec revealui-harnesses content sync --generator revealui
```

## What adapters must do

1. Open **`manager.json`** when entering the project.
2. Treat **`content/`** as the generated, committed shared-policy tree (from `@revealui/harnesses`). Claude Code loads definition bodies from `.claude/rules/` (GAP-421 mirrors). Grok loads preamble tier 1 from `.grok/rules/` (Grok generator); remaining definition rules are on-demand skills under `.grok/skills/rule-*/`. Do not turn `[compat.claude] rules` on to ingest the Claude dump.
3. Use **tracker.path** for day-to-day free surfaces (fleet: `docs/TRACKER.md`).
4. Product I/O via **RevealUI MCP** (token from revvault / `rfg`) — not vendor side channels.
5. **Do not** full-copy hardlines into `~/.claude` or `~/.grok`.

## Machine vs project

| Root | Role |
|------|------|
| `./.revealui` | **This** manager (project) |
| `~/.revealui` | Operator secrets (revvault) + harness config backup — not product policy |

## Related

- GAP-406 (adapter-only + manager)  
- ADR `2026-07-21-harness-policy-runtime-launch-planes`  
- ADR `2026-07-22-single-fleet-tracker`
