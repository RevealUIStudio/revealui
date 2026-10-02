'use strict';
// manager-resolver.cjs — locate built @revealui/harnesses manager/content modules
// (GAP-421 §6.2). Mirrors gates-resolver.cjs's resolution pattern: load the
// built dist through a same-repo relative path, never the bare
// `@revealui/harnesses` specifier (which would require a package.json
// dependency edge that scripts/validate/boundary.ts Check 4 forbids for an
// optional Fair Source package).
//
// Unlike gates-resolver.cjs, this resolver has no REVEALUI_HARNESSES_DIR
// fallback: validation consumers use this same checkout, so local built
// manager/content modules are the only supported resolution route.
//
// Returns null when the dist is absent; loading errors propagate. The caller
// decides how to degrade. structure.ts treats a null resolution as fail
// closed, matching the GAP-406 hard-fail posture for a missing/invalid
// manager.json (a silently-skipped manager check is the same class of miss
// as a silently-skipped guardrail-2 hold).

const fs = require('node:fs');
const path = require('node:path');

const LOCAL_DIST_PATH = path.join(
  __dirname,
  '..',
  '..',
  'packages',
  'harnesses',
  'dist',
  'manager',
  'index.js',
);

/**
 * @returns {unknown | null}
 */
function resolveManagerModule() {
  if (fs.existsSync(LOCAL_DIST_PATH)) {
    return require(LOCAL_DIST_PATH);
  }

  return null;
}

const LOCAL_CONTENT_DIST_PATH = path.join(
  __dirname,
  '..',
  '..',
  'packages',
  'harnesses',
  'dist',
  'content',
  'index.js',
);

/** @returns {unknown | null} */
function resolveContentModule() {
  if (fs.existsSync(LOCAL_CONTENT_DIST_PATH)) {
    return require(LOCAL_CONTENT_DIST_PATH);
  }
  return null;
}

module.exports = {
  resolveManagerModule,
  resolveContentModule,
  LOCAL_DIST_PATH,
  LOCAL_CONTENT_DIST_PATH,
};
