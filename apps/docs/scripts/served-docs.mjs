// Single source of truth for the docs public/internal serving boundary.
//
// FAIL-CLOSED: a doc is served on the public site (docs.revealui.com) only when
// its frontmatter explicitly says `visibility: public`. Anything else — internal,
// a missing visibility field, an unknown value, or no frontmatter at all — is
// withheld. This replaces the previous fail-open hardcoded blocklists (which
// leaked any internal doc that nobody remembered to add to the list).
//
// No authored regex (fleet M2 hardline): a line scan over the frontmatter block.
// Plain .mjs so it can be imported by the Vite plugin and the manifest builder
// (TS) AND run under bare `node` from copy-docs.sh's prune step.

import { basename } from 'node:path';

// Defense-in-depth backstop: these credential-bearing files are NEVER served,
// even if their frontmatter is mis-tagged `visibility: public`.
export const NEVER_SERVE = new Set([
  'SECRETS.md',
  'CREDENTIAL-ROTATION-RUNBOOK.md',
  'DEPLOYMENT-RUNBOOK.md',
  'gap-016-cron-secret-rotation.md',
]);

// Defense-in-depth backstop (path): docs under these directories are owner or
// operations material and are NEVER served, even if their frontmatter is
// mis-tagged `visibility: public`. Compared per path segment, case-insensitive.
export const NEVER_SERVE_DIRS = new Set(['distribution', 'runbooks', 'internal', 'outreach', 'archive']);

// Defense-in-depth backstop (name): a doc whose file name contains one of these
// markers is NEVER served (owner checklists, runbooks).
export const NEVER_SERVE_NAME_MARKERS = [
  'OWNER-PUBLISH',
  'OWNER-LAUNCH',
  'OWNER-CHECKLIST',
  'RUNBOOK',
];

// Defense-in-depth backstop (audience): frontmatter `audience` values that are
// never public.
export const NEVER_SERVE_AUDIENCES = new Set(['owner', 'internal', 'private']);

/**
 * Read one key from a doc's leading YAML frontmatter.
 * Returns the (unquoted) value, or null when there is no frontmatter block or no
 * such key inside it.
 * @param {string} content
 * @param {string} key
 * @returns {string | null}
 */
export function readFrontmatterValue(content, key) {
  const lines = content.split('\n');
  if ((lines[0] ?? '').trim() !== '---') {
    return null;
  }
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '---') {
      return null; // end of frontmatter, no such key
    }
    const idx = line.indexOf(':');
    if (idx > 0 && line.slice(0, idx).trim() === key) {
      let v = line.slice(idx + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      return v;
    }
  }
  return null;
}

/**
 * Read the `visibility` value from a doc's leading YAML frontmatter.
 * @param {string} content
 * @returns {string | null}
 */
export function readVisibility(content) {
  return readFrontmatterValue(content, 'visibility');
}

// Upper-cased NEVER_SERVE basenames, so `secrets.md` is withheld like `SECRETS.md`.
const NEVER_SERVE_UPPER = new Set([...NEVER_SERVE].map((name) => name.toUpperCase()));

/**
 * True when a file basename is on the NEVER_SERVE list, compared
 * case-insensitively.
 * @param {string} name
 * @returns {boolean}
 */
export function isNeverServeBasename(name) {
  return NEVER_SERVE_UPPER.has(name.toUpperCase());
}

/**
 * True when the path or file name is on a never-serve backstop (directory or
 * name marker), regardless of frontmatter.
 * @param {string} relativePath path relative to the docs/ root
 * @returns {boolean}
 */
export function isNeverServedPath(relativePath) {
  const parts = relativePath.split('\\').join('/').split('/');
  const name = parts[parts.length - 1] ?? '';
  if (isNeverServeBasename(name)) {
    return true;
  }
  for (const dir of parts.slice(0, -1)) {
    if (NEVER_SERVE_DIRS.has(dir.toLowerCase())) {
      return true;
    }
  }
  const upper = name.toUpperCase();
  return NEVER_SERVE_NAME_MARKERS.some((marker) => upper.includes(marker));
}

/**
 * Fail-closed serving decision: served only when `visibility: public` AND the
 * file is not on the never-serve backstop lists (path, name, audience).
 * @param {string} relativePath  path of the doc relative to the docs/ root
 * @param {string} content       the doc's full text
 * @returns {boolean}
 */
export function isPubliclyServed(relativePath, content) {
  if (isNeverServedPath(relativePath)) {
    return false;
  }
  const audience = readFrontmatterValue(content, 'audience');
  if (audience !== null && NEVER_SERVE_AUDIENCES.has(audience.toLowerCase())) {
    return false;
  }
  return readVisibility(content) === 'public';
}
