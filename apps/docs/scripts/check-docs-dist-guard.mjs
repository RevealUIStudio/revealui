#!/usr/bin/env node
// CI and build gate: fail when internal, owner or ops files would be served by
// the docs site. Scans apps/docs/public (always) and apps/docs/dist (when it
// exists, for example right after `vite build`). Rules live in ./dist-guard.mjs.
//
// Usage:
//   node scripts/check-docs-dist-guard.mjs          # public/ and dist/ if built
//   node scripts/check-docs-dist-guard.mjs --dist   # require dist/ to exist

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findServedTreeLeaks } from './dist-guard.mjs';
import { docsSourceDir } from './docs-publish.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const docsAppRoot = join(here, '..');
const docsSource = docsSourceDir(docsAppRoot);
const requireDist = process.argv.includes('--dist');

async function exists(p) {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

const problems = [];
for (const p of await findServedTreeLeaks(join(docsAppRoot, 'public'), { kind: 'public' })) {
  problems.push(`public/${p}`);
}
const distDir = join(docsAppRoot, 'dist');
if (await exists(distDir)) {
  for (const p of await findServedTreeLeaks(distDir, { kind: 'dist', docsSource })) {
    problems.push(`dist/${p}`);
  }
} else if (requireDist) {
  problems.push('dist/: not found (build first)');
}

if (problems.length) {
  process.stderr.write(`check-docs-dist-guard: ${problems.length} violation(s)\n`);
  for (const p of problems) process.stderr.write(`  ${p}\n`);
  process.exit(1);
}
process.stdout.write('check-docs-dist-guard: ok\n');
