---
"@revealui/harnesses": minor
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
