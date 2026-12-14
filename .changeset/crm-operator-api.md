---
"@revealui/db": minor
"@revealui/contracts": minor
---

Add the operator-only Studio CRM API: `@revealui/db/queries/crm` (list, get, create, update, archive and restore for organizations, contacts and deals, the stage move with its stage_change activity, and deal activities) and strict request contracts that leave deal owner, activity author, occurred time, external ref and stage_change rows to the server. The server mounts the routes at `/api/admin/crm` behind `REVEALUI_CRM_ENABLED` (default off) and the platform operator gate, with every write and its audit row in one transaction.
