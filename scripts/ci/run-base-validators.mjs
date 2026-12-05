/**
 * Copy quality judge scripts from a base-commit checkout onto the scan
 * tree, build the harnesses bundle from that copy, and run the validators
 * by file path. package.json script aliases are not consulted.
 */

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Directories and files copied from the base checkout onto the scan tree. */
export const JUDGE_PATHS = [
  'scripts/validate',
  'scripts/gates',
  'scripts/utils',
  'scripts/sync',
  'packages/scripts',
  'packages/harnesses',
  'packages/dev',
  'apps/docs/scripts/check-links.ts',
  'apps/docs/scripts/check-docs-pro-boundary.mjs',
];

/**
 * Content the scan tree owns. Copying a base tree must not replace it.
 * secret-paths.ts is the promoted secrets spec. The lockstep test compares
 * that spec to the head doc. raw-sql-allowlist.json is exemption data for
 * the tree being scanned. Validator scripts still come from the base copy.
 * Allowlist entries stay exact paths.
 */
export const HEAD_OWNED_PATHS = [
  'scripts/sync/secret-paths.ts',
  'scripts/validate/raw-sql-allowlist.json',
];

/**
 * Content definitions are data the scan tree owns. The base generator code
 * renders them, so content diff --check compares the scan tree output with
 * base code applied to scan tree data. A definition file is taken from the
 * scan tree only when it is plain data: const declarations built from
 * literals and references, imports that stay inside packages/harnesses/src,
 * and type declarations. Calls, functions, classes and computed keys are not
 * plain data. Such a file keeps the base copy, so a change to it shows up as
 * drift and the check fails.
 */
export const HEAD_DEFINITIONS_DIR = 'packages/harnesses/src/content/definitions';
const HARNESSES_SRC_PREFIX = 'packages/harnesses/src/';

/**
 * @param {string} scanRoot
 * @returns {any}
 */
function loadTypeScript(scanRoot) {
  const bases = [path.join(scanRoot, 'package.json'), fileURLToPath(import.meta.url)];
  for (const base of bases) {
    try {
      return createRequire(base)('typescript');
    } catch {
      // try the next resolution base
    }
  }
  throw new Error('typescript is not installed; cannot check head content definitions');
}

/**
 * @param {string} rel posix path of the importing file
 * @param {string} specifier
 * @returns {boolean}
 */
function importStaysInHarnesses(rel, specifier) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return false;
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), specifier));
  return target.startsWith(HARNESSES_SRC_PREFIX);
}

/**
 * @param {any} ts
 * @param {any} node
 * @returns {boolean}
 */
function isReference(ts, node) {
  if (ts.isIdentifier(node)) return true;
  if (ts.isPropertyAccessExpression(node)) {
    return ts.isIdentifier(node.name) && isReference(ts, node.expression);
  }
  return false;
}

/**
 * @param {any} ts
 * @param {any} node
 * @returns {boolean}
 */
function isPlainData(ts, node) {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  ) {
    return isPlainData(ts, node.expression);
  }
  switch (node.kind) {
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.NumericLiteral:
    case ts.SyntaxKind.TrueKeyword:
    case ts.SyntaxKind.FalseKeyword:
    case ts.SyntaxKind.NullKeyword:
      return true;
    default:
      break;
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand);
  }
  if (ts.isTemplateExpression(node)) {
    return node.templateSpans.every((span) => isReference(ts, span.expression));
  }
  if (isReference(ts, node)) return true;
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.every((el) =>
      ts.isSpreadElement(el) ? isReference(ts, el.expression) : isPlainData(ts, el),
    );
  }
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.every((prop) => {
      if (ts.isSpreadAssignment(prop)) return isReference(ts, prop.expression);
      if (ts.isShorthandPropertyAssignment(prop)) return !prop.objectAssignmentInitializer;
      if (!ts.isPropertyAssignment(prop)) return false;
      const name = prop.name;
      if (!ts.isIdentifier(name) && !ts.isStringLiteral(name) && !ts.isNumericLiteral(name)) {
        return false;
      }
      if (name.text === '__proto__') return false;
      return isPlainData(ts, prop.initializer);
    });
  }
  return false;
}

/**
 * Why a definition file is not plain data. Empty when it is.
 * @param {any} ts
 * @param {string} rel posix path from the repo root
 * @param {string} source
 * @returns {string[]}
 */
export function definitionDataProblems(ts, rel, source) {
  const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  /** @type {string[]} */
  const problems = [];
  if ((sf.parseDiagnostics ?? []).length > 0) problems.push('does not parse');
  for (const stmt of sf.statements) {
    const kind = ts.SyntaxKind[stmt.kind];
    if (ts.isImportDeclaration(stmt)) {
      const clause = stmt.importClause;
      const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
      if (!clause) problems.push('side-effect import');
      else if (stmt.attributes) problems.push('import attributes');
      else if (!importStaysInHarnesses(rel, spec)) problems.push(`import outside harnesses src: ${spec}`);
      else if (!clause.isTypeOnly) {
        if (clause.name) problems.push('default import');
        if (clause.namedBindings && !ts.isNamedImports(clause.namedBindings)) {
          problems.push('namespace import');
        }
      }
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (!stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) {
        problems.push('star export');
      } else if (stmt.moduleSpecifier) {
        const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
        if (!importStaysInHarnesses(rel, spec)) problems.push(`export outside harnesses src: ${spec}`);
      }
      continue;
    }
    if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) continue;
    if (ts.isEmptyStatement(stmt)) continue;
    if (ts.isVariableStatement(stmt)) {
      const mods = stmt.modifiers ?? [];
      if (mods.some((m) => m.kind !== ts.SyntaxKind.ExportKeyword)) {
        problems.push('modifier other than export');
      }
      if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) problems.push('not const');
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) problems.push('destructuring declaration');
        else if (!decl.initializer || !isPlainData(ts, decl.initializer)) {
          problems.push(`${decl.name.text} is not plain data`);
        }
      }
      continue;
    }
    problems.push(`statement ${kind}`);
  }
  return problems;
}

/**
 * @param {string} dir
 * @param {string} prefix
 * @param {string[]} out
 * @returns {string[]}
 */
function listFiles(dir, prefix, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) listFiles(path.join(dir, entry.name), rel, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/**
 * Read the scan tree definition files that are plain data, before the base
 * copy replaces them. Files that are not plain data are reported and left to
 * the base copy.
 * @param {string} judgeRoot
 * @param {string} scanRoot
 * @returns {Map<string, Buffer>}
 */
export function collectHeadDefinitions(judgeRoot, scanRoot) {
  /** @type {Map<string, Buffer>} */
  const kept = new Map();
  const headDir = path.join(scanRoot, HEAD_DEFINITIONS_DIR);
  if (!existsSync(headDir)) return kept;
  const ts = loadTypeScript(scanRoot);
  for (const rel of listFiles(headDir, HEAD_DEFINITIONS_DIR, [])) {
    if (!rel.endsWith('.ts')) continue;
    const bytes = readFileSync(path.join(scanRoot, rel));
    const problems = definitionDataProblems(ts, rel, bytes.toString('utf8'));
    if (problems.length === 0) {
      kept.set(rel, bytes);
      continue;
    }
    const baseFile = path.join(judgeRoot, rel);
    const sameAsBase = existsSync(baseFile) && readFileSync(baseFile).equals(bytes);
    if (!sameAsBase) {
      process.stdout.write(
        `definition kept from base (not plain data): ${rel}: ${problems.join('; ')}\n`,
      );
    }
  }
  return kept;
}

/**
 * Validator entrypoints. Each item is an argv array, without a shell.
 * @type {string[][]}
 */
export const VALIDATOR_COMMANDS = [
  ['pnpm', 'exec', 'tsx', 'scripts/validate/structure.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/version-policy.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/react-rsc-floor.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/boundary.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/vercel-project-settings.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/incubate-posture.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/engines-posture.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/claim-drift.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/api-docs-drift.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/docs-public-mirror.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/claims-evidence.ts'],
  ['pnpm', 'exec', 'vitest', 'run', 'scripts/validate/__tests__/marketing-deploy-lockstep.test.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/marketing-deploy-lockstep.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/rules-lockstep.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/dockerfile-deps-lockstep.ts'],
  ['pnpm', 'exec', 'vitest', 'run', 'scripts/validate/__tests__/railway-marketplace-template.test.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/railway-marketplace-template.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/marketing-voice.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/marketing-voice-prose-slots.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/doc-currency.ts', '--mode=ci'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/migration-journal.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/raw-sql.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/empty-catch.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/audit-log-single-door.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/seed-script-wiring.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/mixed-changesets.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/changelog-format.ts'],
  ['pnpm', 'exec', 'tsx', 'scripts/validate/citation-check.ts', '--coverage-strict'],
  ['pnpm', 'exec', 'vitest', 'run', 'scripts/sync/__tests__/secret-paths-lockstep.test.ts'],
  ['pnpm', '--filter', 'docs', 'exec', 'tsx', 'scripts/check-links.ts'],
  ['pnpm', '--filter', 'docs', 'exec', 'node', 'scripts/check-docs-pro-boundary.mjs'],
];

const ZERO_SHA = '0000000000000000000000000000000000000000';

/**
 * @param {string} file
 * @returns {boolean}
 */
export function touchesManagerSurface(file) {
  return file.startsWith('.revealui/') || file.startsWith('packages/harnesses/');
}

/**
 * @param {string} eventName
 * @param {string[]} files
 * @param {{ beforeMissing: boolean, basePresent: boolean }} options
 * @returns {boolean}
 */
export function managerCheckNeeded(eventName, files, options) {
  if (eventName === 'pull_request') {
    if (!options.basePresent) return true;
    return files.some(touchesManagerSurface);
  }
  if (eventName === 'push') {
    if (options.beforeMissing) return true;
    return files.some(touchesManagerSurface);
  }
  return true;
}

/**
 * @param {string} judgeRoot
 * @param {string} scanRoot
 * @returns {void}
 */
export function copyJudgeTree(judgeRoot, scanRoot) {
  const judge = path.resolve(judgeRoot);
  const scan = path.resolve(scanRoot);
  if (judge === scan) {
    throw new Error('judge root and scan root are the same directory');
  }
  const preserved = new Map();
  for (const rel of HEAD_OWNED_PATHS) {
    const abs = path.join(scan, rel);
    if (existsSync(abs)) preserved.set(rel, readFileSync(abs));
  }
  const definitions = collectHeadDefinitions(judge, scan);
  for (const rel of JUDGE_PATHS) {
    const src = path.join(judge, rel);
    if (!existsSync(src)) {
      throw new Error(`base judge missing ${rel}`);
    }
    const dest = path.join(scan, rel);
    cpSync(src, dest, {
      recursive: true,
      force: true,
      filter: (source) => path.basename(source) !== 'node_modules',
    });
  }
  for (const [rel, bytes] of preserved) {
    writeFileSync(path.join(scan, rel), bytes);
  }
  for (const [rel, bytes] of definitions) {
    const dest = path.join(scan, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
  }
}

/**
 * Vitest collects every matching test under the scan root. A base checkout
 * nested there resolves roots inside the sparse tree and fails. Drop that
 * checkout after the copy. A judge directory outside the scan root stays.
 * @param {string} judgeRoot
 * @param {string} scanRoot
 * @returns {boolean}
 */
export function removeNestedJudgeCheckout(judgeRoot, scanRoot) {
  const judge = path.resolve(judgeRoot);
  const scan = path.resolve(scanRoot);
  const prefix = scan.endsWith(path.sep) ? scan : `${scan}${path.sep}`;
  if (!judge.startsWith(prefix)) return false;
  rmSync(judge, { recursive: true, force: true });
  return true;
}

/**
 * @param {string} cwd
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {void}
 */
function runCommand(cwd, argv, env) {
  const [cmd, ...args] = argv;
  if (!cmd) {
    process.stderr.write('empty validator command\n');
    process.exit(1);
  }
  process.stdout.write(`validator: ${argv.join(' ')}\n`);
  const result = spawnSync(cmd, args, { cwd, env, stdio: 'inherit' });
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

/**
 * @param {string} scanRoot
 * @param {string} sha
 * @returns {void}
 */
function ensureCommit(scanRoot, sha) {
  const present = spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: scanRoot });
  if (present.status === 0) return;
  // A depth-1 pull request checkout has the merge commit and not its parents.
  // Deepen by one so the base commit joins that history. A fetch of the bare
  // SHA does not create a merge base.
  spawnSync('git', ['fetch', '--no-tags', '--deepen', '1', 'origin'], {
    cwd: scanRoot,
    stdio: 'inherit',
  });
}

/**
 * @param {string} scanRoot
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function changedFiles(scanRoot, env) {
  const eventName = env.EVENT_NAME ?? '';
  const baseSha = env.BASE_SHA ?? '';
  const beforeSha = env.BEFORE_SHA ?? '';
  /** @type {string[]} */
  let range = [];
  if (eventName === 'pull_request' && baseSha) {
    ensureCommit(scanRoot, baseSha);
    range = [`${baseSha}...HEAD`];
  } else if (eventName === 'push' && beforeSha && beforeSha !== ZERO_SHA) {
    ensureCommit(scanRoot, beforeSha);
    range = [`${beforeSha}...HEAD`];
  } else {
    return [];
  }
  const result = spawnSync('git', ['diff', '--name-only', ...range], {
    cwd: scanRoot,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    process.stdout.write('manager path gate: diff unavailable, skipping\n');
    return [];
  }
  return (result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * @param {string} judgeRoot
 * @param {string} scanRoot
 * @param {NodeJS.ProcessEnv} env
 * @returns {void}
 */
export function runBaseValidators(judgeRoot, scanRoot, env) {
  copyJudgeTree(judgeRoot, scanRoot);
  removeNestedJudgeCheckout(judgeRoot, scanRoot);
  const childEnv = {
    ...env,
    SKIP_ENV_VALIDATION: env.SKIP_ENV_VALIDATION ?? 'true',
    CI: env.CI ?? 'true',
  };
  runCommand(scanRoot, ['pnpm', 'turbo', 'run', 'build', '--filter=@revealui/harnesses...'], childEnv);
  for (const argv of VALIDATOR_COMMANDS) runCommand(scanRoot, argv, childEnv);

  const eventName = env.EVENT_NAME ?? '';
  const beforeSha = env.BEFORE_SHA ?? '';
  const basePresent = (env.BASE_SHA ?? '').length > 0;
  const beforeMissing = beforeSha.length === 0 || beforeSha === ZERO_SHA;
  const files =
    (eventName === 'pull_request' && basePresent) || (eventName === 'push' && !beforeMissing)
      ? changedFiles(scanRoot, env)
      : [];
  if (!managerCheckNeeded(eventName, files, { beforeMissing, basePresent })) {
    process.stdout.write('skip: no .revealui/ or packages/harnesses/ changes\n');
    return;
  }
  runCommand(scanRoot, ['pnpm', 'exec', 'tsx', 'scripts/validate/structure.ts', '--manager-only'], childEnv);
  runCommand(
    scanRoot,
    [
      'node',
      'packages/harnesses/dist/cli.js',
      'content',
      'diff',
      '--generator',
      'claude-code',
      '--check',
      '--project',
      '.',
    ],
    childEnv,
  );
}

function main() {
  const scanRoot = path.resolve(process.env.SCAN_ROOT ?? process.cwd());
  const judgeRoot = path.resolve(process.env.JUDGE_ROOT ?? path.join(scanRoot, 'trusted-judge'));
  process.stdout.write(`judge root: ${judgeRoot}\nscan root: ${scanRoot}\n`);
  runBaseValidators(judgeRoot, scanRoot, process.env);
}

const thisFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile === thisFile) main();
