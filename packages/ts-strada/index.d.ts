/**
 * Strada TypeScript Compiler API surface (typescript@6.x).
 *
 * TypeScript 7 (Corsa) does not ship the classic Compiler API as a drop-in,
 * while Next.js can typecheck through its TypeScript CLI backend. The monorepo
 * catalog upgrade and migration to the new TypeScript 7.1 API have separate
 * acceptance criteria. Import this package for current classic createSourceFile /
 * forEachChild / is* helpers — do not import `typescript` for classic API work.
 */
import ts = require('typescript');
export = ts;
