---
'@revealui/contracts': patch
'@revealui/paywall': patch
---

Self-serve upgrade requests accept an optional month or year interval. Resolving a missing or inactive billing catalog row returns 404 with a plan-not-available message instead of a server error.
