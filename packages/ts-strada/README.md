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
| Next.js build typecheck (`apps/admin`) | project-local `typescript` CLI; Next.js 16.3.8 and 16.4.4 enable that backend by default |

## Why this package exists

TypeScript **7 (Corsa)** does not provide the classic Compiler API as a drop-in
replacement. This wrapper exists for callers of that API, not as a prerequisite
for Next.js. Next.js has a [TypeScript CLI backend](https://github.com/vercel/next.js/pull/95639)
that supports TypeScript 7. The installed 16.3.8 and published 16.4.4 packages
default `experimental.useTypeScriptCli` to `true`; their retained classic API
implementation does not imply that the normal build requires it.

The monorepo catalog currently pins TypeScript 6.0.3. A Corsa upgrade must verify
the actual Next build and peer dependency type compatibility. This package is
the **single import** for current classic Compiler API work. A compiler catalog
upgrade and an API migration have separate acceptance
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
