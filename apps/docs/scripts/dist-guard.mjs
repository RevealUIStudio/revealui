// Docs dist guard: fail-closed check that nothing internal is shipped by the
// docs site. Everything under apps/docs/public/ is copied verbatim into dist/
// and served at the site root, so both trees are scanned with the same rules.
//
// Rules (allowlist first, then content):
//   1. No hidden files or directories (dotfiles, .env, .git, .gitkeep).
//   2. No source maps in the served tree (never ship .map).
//   3. Only known static extensions; .txt/.xml/.webmanifest only by exact name.
//   4. Markdown only as a publicly served doc (dist) or under docs-pro/ with an
//      explicit, non-internal visibility, and never on a NEVER_SERVE list.
//
// Zero authored regex: string and Set checks only (fleet hardline).
// Dirent-based walk, read-only.

import { readdir, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { collectPublicDocRels } from './docs-publish.mjs';
import { isNeverServedPath, isPubliclyServed, readVisibility } from './served-docs.mjs';

/** Hand-authored markdown allowed under public/ (and dist/). */
export const HAND_AUTHORED_MD_DIRS = new Set(['docs-pro']);

/** Static extensions that are always fine in a served tree. */
export const SAFE_EXTENSIONS = new Set([
  '.html',
  '.css',
  '.js',
  '.mjs',
  '.woff',
  '.woff2',
  '.png',
  '.svg',
  '.ico',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
]);

/** Text-like extensions allowed only by exact file name at the site root. */
export const ROOT_TEXT_ALLOWLIST = new Set([
  'robots.txt',
  'llms.txt',
  'sitemap.xml',
  'site.webmanifest',
]);

/**
 * @param {string} root directory to scan (apps/docs/public or apps/docs/dist)
 * @param {{ docsSource?: string, kind: 'public' | 'dist' }} opts
 * @returns {Promise<string[]>} human-readable problems (empty when clean)
 */
export async function findServedTreeLeaks(root, opts) {
  const problems = [];
  const publicRels =
    opts.kind === 'dist' && opts.docsSource ? await collectPublicDocRels(opts.docsSource) : null;

  async function walk(dir, rel) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    for (const ent of entries) {
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      const full = join(dir, ent.name);
      if (ent.name.startsWith('.')) {
        problems.push(`${relPath}: hidden file or directory is served`);
        continue;
      }
      if (ent.isDirectory()) {
        await walk(full, relPath);
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = extname(ent.name).toLowerCase();
      if (ext === '.map') {
        problems.push(`${relPath}: source map is served`);
        continue;
      }
      if (ext === '.md' || ext === '.mdx') {
        const top = relPath.split('/')[0] ?? '';
        const handAuthored = HAND_AUTHORED_MD_DIRS.has(top) && relPath.includes('/');
        if (isNeverServedPath(relPath)) {
          problems.push(`${relPath}: markdown on a never-serve path or name list`);
          continue;
        }
        if (handAuthored) {
          const vis = readVisibility(await readFile(full, 'utf8'));
          if (vis === null || vis === 'internal') {
            problems.push(`${relPath}: docs-pro markdown is missing a public visibility`);
          }
          continue;
        }
        if (opts.kind === 'public') {
          problems.push(`${relPath}: markdown under public/ must live in docs/ (publish plane)`);
          continue;
        }
        if (publicRels && !publicRels.has(relPath)) {
          problems.push(`${relPath}: markdown in dist/ is not a publicly served doc`);
          continue;
        }
        if (publicRels && !isPubliclyServed(relPath, await readFile(full, 'utf8'))) {
          problems.push(`${relPath}: markdown in dist/ fails the serving rules`);
        }
        continue;
      }
      if (SAFE_EXTENSIONS.has(ext)) continue;
      if (!rel && ROOT_TEXT_ALLOWLIST.has(ent.name)) continue;
      problems.push(`${relPath}: file type is not on the docs static allowlist (${basename(ent.name)})`);
    }
  }

  await walk(root, '');
  return problems.sort();
}
