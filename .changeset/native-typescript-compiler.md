---
"@revealui/db": minor
"@revealui/knowledge-graph": minor
"@revealui/claim-gates": minor
"@revealui/contracts": minor
"@revealui/cli": patch
"@revealui/harnesses": patch
"@revealui/mcp": patch
---

Move owned compiler tooling to the exact TypeScript 7.1 Beta native API and remove the private classic compiler wrapper. AST scans retain source files only while their compiler client is alive, reuse clients across batches, and expose native failures instead of returning incomplete graphs or script registries. Native AST operations require TypeScript's platform binary, installed through its normal optional platform dependency.

The internal database parsing helper now accepts a caller-owned API and returns a disposable source lease. Generated Zod schemas name their exact public Drizzle schema types so declaration emission remains portable; the optional generated contract subpaths declare their database peer. Next.js templates use 16.4.4, and native starter templates use the pinned beta compiler.
