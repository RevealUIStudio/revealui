import type { Rule } from '../../schemas/rule.js';

/**
 * Agents propose; owners dispose (owner hardline 2026-07-10).
 */
export const dispositionActionsRule: Rule = {
  id: 'disposition-actions',
  tier: 'oss',
  name: 'Disposition Actions',
  description:
    'Agent work is proposal-shaped by default; merge, gate labels, force-push, and repo mutation need named owner authorization',
  scope: 'global',
  preambleTier: 1,
  tags: ['git', 'security', 'hardline', 'governance'],
  content: `# Disposition Actions — Propose, Don't Dispose

Agent work is **proposal-shaped by default**. A proposal produces an artifact
someone else can act on; a disposition consummates an outcome. Proposals never
need special authorization; dispositions always do.

## Always safe (proposal-shaped)

- Reading, grepping, auditing; empirical tests in session scratch
- Posting a *short* public verdict marker on PRs (attack writeups stay private)
- Creating worktrees, committing to fresh branches, pushing feature branches
- Opening PRs, filing gaps, authoring specs and lane docs

## Disposition-shaped (requires named in-session owner authorization)

- Merging any PR the agent authored this session
- Merging any PR whose subject matter is security (design docs included)
- Applying gate-clearing labels (\`security-reviewed\` and siblings)
- Deleting remote branches
- Mutating repo settings, rulesets, required checks, Actions secrets, webhooks
- Force pushes, history rewrites, removing another session's worktree

A blanket preference in memory ("merge green PRs") does **not** cover
security-classed items. Only named in-session words or a standing settings
allow rule do.

## Never bundle a disposition with anything else

One disposition action per shell command, alone. Mid-bundle blocks leave half-
executed state.

## When a PR is ready and no authorization exists

Stop at the open PR. Identify the owner action in GitHub's UI for security review;
for other dispositions, list the exact one-line owner command under owner actions.
Do not re-send a blocked command or accomplish the disposition through another
tool.

## Security review in GitHub

The named owner uses the GitHub PR UI to apply \`security-reviewed\` after
reviewing the current head and its required checks. The base-pinned security
review gate checks the label actor and PR timeline; a later push or base change
requires a fresh label. Agents must not apply this label for the owner.

## Owner-action \`gh\` form (all sessions, all harnesses)

Prefer short \`-R owner/repo\` over long \`--repo\`. Always pin the repo so the
command works from any cwd. Prefer unquoted label values when the label has no
spaces. Security clearance uses the GitHub UI as described above.

Same shape for other owner one-liners: \`gh pr merge <n> -R owner/repo …\`,
\`gh pr view <n> -R owner/repo …\`, \`gh pr checks <n> -R owner/repo\`. Hooks that
print clearance commands (for example sec-review-pending) already use \`-R\`;
agent wrap-ups and skills must match.

## References

- Sibling: tracker-first, quality-over-speed, durable-solutions
- Adapter glue may deny merge/force at the permission layer; this rule is the
  policy body adapters must not re-author in full.
`,
};
