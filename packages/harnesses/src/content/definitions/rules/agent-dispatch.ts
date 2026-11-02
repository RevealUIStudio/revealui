import type { Rule } from '../../schemas/rule.js';

export const agentDispatchRule: Rule = {
  id: 'agent-dispatch',
  tier: 'pro',
  name: 'Agent Profile Dispatch',
  description: 'When to dispatch specialized profiles from the native manager content root',
  scope: 'project',
  preambleTier: 4,
  tags: ['agents', 'coordination'],
  content: `# Agent Profile Dispatch

Profiles live in \`{{CONTENT_ROOT}}/agents/\`. Read the applicable profile and
use the supported dispatch capability exposed by the current runtime when work
requires a specialist. If dispatch is unavailable, report that capability gap;
do not infer a tool name or load profiles from another adapter home.

## Profiles

| Profile | When to spawn |
|---------|--------------|
| \`gate-runner\` | Running the full CI gate (\`pnpm gate\`), verifying the repo is clean before a push or release |
| \`security-reviewer\` | Auditing auth flows, reviewing security-sensitive PRs, checking new API routes for vulnerabilities |
| \`builder\` | Large feature implementation spanning multiple packages that would pollute the current session context |
| \`tester\` | Writing test suites, achieving coverage targets, fixing batches of failing tests |
| \`docs-sync\` | Updating public docs, syncing API reference, writing changelogs, keeping MASTER_PLAN in sync |
| \`linter\` | Bulk lint fixes, unused declaration sweeps, \`any\` type removal, Biome cleanup across the monorepo |

## Rules

1. Don't spawn a profile for work that takes under 15 minutes in the current session.
2. Check the workboard before spawning  -  another agent may already own that area.
3. Always give spawned agents:
   - Current phase from the internal planning hub's MASTER_PLAN.md
   - Relevant workboard state
   - The specific task and acceptance criteria
4. Spawned agents report findings back to the parent. Only the parent updates MASTER_PLAN.md.
5. Spawned agents must not create plan files outside MASTER_PLAN.md (see \`planning.md\`).`,
};
