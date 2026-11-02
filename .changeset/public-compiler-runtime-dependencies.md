---
"@revealui/db": patch
"@revealui/knowledge-graph": patch
"@revealui/claim-gates": patch
---

Resolve the compiler API import through an exact published TypeScript dependency
in each owning package. Knowledge-graph requires the compiler because its public
extractor entrypoint imports it eagerly. Standalone consumers no longer need a
private workspace shim or dependency override. Release validation rejects public
runtime, optional and peer dependencies on private workspace packages.
