---
"@revealui/harnesses": minor
---

Read native coordination from `.revealui` and report missing or unavailable
workboards. Serialize workboard and temp-registry metadata with retained kernel
locks, durable atomic replacement, and stale-save conflict checks.

Temp path records no longer authorize shell validation, deletion, expiry cleanup
or evidence pruning. Confirmation records observed absence only; occupied or
uncertain paths remain held. Native manifest reads never migrate another store.

The lock API now returns an acquisition handle, requires that handle for release,
and retains its lock inode. The native Linux backend requires `/usr/bin/flock`;
old PID lock records require reviewed migration before activation. Temp saves
require the original loaded manifest; execution/deletion injection options and
expiry-policy exports are removed.
