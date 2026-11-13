---
"@revealui/auth": patch
---

Serialize concurrent database-backed auth counter updates through the maintained transaction owner, including missing and expired entries. Propagate update errors without a non-atomic retry.
