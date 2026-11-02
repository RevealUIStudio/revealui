---
"@revealui/harnesses": minor
"@revealui/db": patch
---

Make native manager configuration authoritative, with explicit adapter selection,
native generated-file ownership, and recoverable publication through the shared
lock and atomic writer. Rename the native content generator to `revealui` and
export `ManagerContentGenerator`; the former generator ID and export are removed.
Preflight setup pointers and selected configuration with content under the same
publication owner, and retire the direct v1 content-pull writer.

Deliver pinned canonical workflow skill trees and resources through the manager.
Runtime catalog discovery uses delivered content and rejects source-checkout
fallback. Workflow invocation accepts canonical skill IDs only. Native workflow tool declarations reject shell and unsupported tools.
Unowned edits, interrupted publication, and missing resources remain explicit;
retired resources are retained for their disposal owner. This adds source delivery
and preparation, without accepting private recovery or native execution.

Add explicit native ownership transition previews and digest-bound application
through the same publication owner. Preserve project canonical rules and metadata,
reject stale or partial reviews, and retain reviewed source provenance during
ordinary interrupted-publication recovery. This initially supports native
RevealUI Agent and RevDev selections; RevCon-owned trees require reconciliation.
Reject unsupported manager fields through the shared configuration schema so
ordinary retries cannot silently discard owner metadata added during interruption.
Validate persisted source/hash ownership for every planned generated output;
matching bytes alone do not establish delivery ownership. Rules lockstep now
validates the native manager before checking explicitly selected vendor surfaces.

Regenerate agent and migration guidance from native policy paths and the current
Neon/pgvector schema owners. Remove stale vendor policy prerequisites, retired
database-client routing and unsupported claims about runtime hook availability.
Make the existing database migration-generation command build the current schema
before Drizzle reads its emitted files, and stop generation on compiler failure.
