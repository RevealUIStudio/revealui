# `@revealui/ts-strada`

**Strada** TypeScript Compiler API for RevealUI monorepo tooling.

This workspace wrapper is private. Published packages that use the compiler API
declare `"@revealui/ts-strada": "npm:typescript@6.0.3"` in their own runtime
dependencies. The import name stays consistent while the installed dependency
resolves directly to the published compiler. Consumers need no override or local
workspace package. Release validation rejects public dependencies on this private
wrapper, including optional and peer dependencies.

| Concern | Package |
|---------|---------|
| `tsc` typecheck / declaration emit | catalog `typescript` (currently **6.0.3**) |
| `createSourceFile` / AST walk | **this package** (`typescript@6.0.3`) |
| Next.js build typecheck (`apps/admin`) | same classic `typescript` (needs `lib/typescript.js`) |

## Why this package exists

TypeScript **7 (Corsa)** drops the classic Compiler API path
(`typescript/lib/typescript.js`). Next.js still requires that path for
`next build` typecheck. Dual-installing 6 + 7 also splits peer-dep type
graphs (for example `lexical@…_typescript@6` vs `…@7`), which fails
assignability across packages.

Until Next (and peer-dep consumers) support Corsa, the monorepo catalog
stays on Strada 6. This package is the **single import** for Compiler API
work. A compiler catalog upgrade and an API migration have separate acceptance
criteria. [TypeScript 7.1 Beta introduces a new compiler API](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1-beta/);
moving these callers requires a port and tests for equivalent parsing, traversal
and extraction results. A dependency version change alone does not perform that
migration.

```ts
import ts from '@revealui/ts-strada';
// or
import * as ts from '@revealui/ts-strada';
```

Do not import `typescript` for Compiler API work in this monorepo.
