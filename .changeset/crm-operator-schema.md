---
"@revealui/db": minor
"@revealui/contracts": minor
---

Add the operator-only Studio CRM schema: crm_organizations, crm_contacts, crm_deals and crm_activities (migration 0055), with stage and activity kind CHECK constraints, soft archive, nullable CMS connection prep columns on deals, and partial unique indexes on consultation_booking_id and external_ref. Add the matching Zod contracts with a strict attribution allowlist. No routes, UI or flag wiring yet.
