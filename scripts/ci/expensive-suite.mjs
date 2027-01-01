/**
 * Wave 2 CI path classifier — docs / markdown / marketing-copy vs full suite.
 *
 * Used by `.github/workflows/ci.yml` and `.github/workflows/ds.yml`. Zero deps
 * so the `changes` job can run it after a shallow checkout with no pnpm install.
 *
 * Cheap (skip unit / integration / build / in-CI E2E / drizzle apply /
 * server-tsx-boot) only when EVERY changed path is copy/docs. Any other path
 * — including apps/admin, apps/server, packages/**, lockfile, workflows,
 * Dockerfiles, e2e — keeps the full suite.
 *
 * Promotion skip is separate. `isSameRepoTestToMainPromotion` is true only
 * for a pull request in this repo whose head ref is exactly `test` and whose
 * base ref is `main`. `--promotion-skip` prints `promote-pr` for that case
 * and `continue` otherwise. The changes job then classifies changed paths.
 */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/**
 * @param {string} file
 * @returns {boolean}
 */
export function isCheapCopyPath(file) {
  if (file.length === 0) return false;
  if (file.endsWith('.md') || file.endsWith('.mdx')) return true;
  if (file === 'docs' || file.startsWith('docs/')) return true;
  if (file.startsWith('apps/docs/public/docs-pro/')) return true;
  if (file.startsWith('apps/marketing/app/content/__tests__/')) return false;
  if (file.startsWith('apps/marketing/app/content/')) return true;
  return false;
}

/**
 * Per-suite CI path classes (fail closed).
 *
 * Every suite flag defaults to 'true'. A changed path may lower a flag only
 * when it is on one of two allowlists:
 *   - docs / marketing copy (isCheapCopyPath, unchanged): lowers every suite.
 *   - scripts/validate/** (non-markdown files): lowers integration, drizzle
 *     migrations, server tsx boot, and E2E; unit tests and build stay on.
 * Any path outside both allowlists, any unsafe path (absolute, backslash,
 * control character, percent sign, leading or trailing whitespace, empty,
 * '.' or '..' segment, trailing slash), any rename, copy, or unknown status,
 * a previous filename, an empty list, or a malformed list raises every suite
 * flag back to 'true'.
 */

export const SUITE_FLAGS = [
  'run_unit',
  'run_build',
  'run_integration',
  'run_migrations',
  'run_boot',
  'run_e2e',
];

const PLAIN_STATUSES = new Set(['added', 'modified', 'removed', 'changed', 'unchanged']);

/**
 * @param {unknown} file
 * @returns {boolean}
 */
export function isSafeRepoPath(file) {
  if (typeof file !== 'string' || file.length === 0) return false;
  if (file !== file.trim()) return false;
  if (file.startsWith('/') || file.endsWith('/')) return false;
  if (file.includes('\\') || file.includes('%')) return false;
  for (const ch of file) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return file.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/**
 * scripts/validate/** files that are not docs / copy. Markdown under
 * scripts/validate keeps the docs / copy class.
 *
 * @param {string} file
 * @returns {boolean}
 */
export function isValidatePath(file) {
  return isSafeRepoPath(file) && file.startsWith('scripts/validate/') && !isCheapCopyPath(file);
}

/**
 * Parses one changed-file line. Plain `path` lines count as modified. Tab
 * separated `status<TAB>path` and `status<TAB>path<TAB>previous_path` lines
 * carry the GitHub file status.
 *
 * @param {string} line
 * @returns {{ status: string, path: string, previousPath: string } | null}
 */
export function parseChangedFileLine(line) {
  const parts = line.split('\t');
  if (parts.length === 1) return { status: 'modified', path: parts[0] ?? '', previousPath: '' };
  if (parts.length === 2) return { status: parts[0] ?? '', path: parts[1] ?? '', previousPath: '' };
  if (parts.length === 3) {
    return { status: parts[0] ?? '', path: parts[1] ?? '', previousPath: parts[2] ?? '' };
  }
  return null;
}

/**
 * @param {unknown} files changed paths, or parsed entries
 * @returns {{ run_unit: boolean, run_build: boolean, run_integration: boolean, run_migrations: boolean, run_boot: boolean, run_e2e: boolean }}
 */
export function classifySuiteFlags(files) {
  const all = {
    run_unit: true,
    run_build: true,
    run_integration: true,
    run_migrations: true,
    run_boot: true,
    run_e2e: true,
  };
  if (!Array.isArray(files) || files.length === 0) return all;
  let sawValidate = false;
  for (const item of files) {
    const entry =
      typeof item === 'string' ? { status: 'modified', path: item, previousPath: '' } : item;
    if (entry === null || typeof entry !== 'object') return all;
    // Own properties only: inherited Object.prototype values never classify.
    if (!Object.hasOwn(entry, 'status') || !Object.hasOwn(entry, 'path')) return all;
    const status = entry.status;
    const file = entry.path;
    const previousPath = Object.hasOwn(entry, 'previousPath') ? (entry.previousPath ?? '') : '';
    if (typeof status !== 'string' || !PLAIN_STATUSES.has(status)) return all;
    if (previousPath !== '') return all;
    if (!isSafeRepoPath(file)) return all;
    if (isCheapCopyPath(file)) continue;
    if (isValidatePath(file)) {
      sawValidate = true;
      continue;
    }
    return all;
  }
  if (sawValidate) {
    return {
      run_unit: true,
      run_build: true,
      run_integration: false,
      run_migrations: false,
      run_boot: false,
      run_e2e: false,
    };
  }
  return {
    run_unit: false,
    run_build: false,
    run_integration: false,
    run_migrations: false,
    run_boot: false,
    run_e2e: false,
  };
}

/**
 * @typedef {Object} PromotionEvent
 * @property {string} eventName
 * @property {string} baseRef
 * @property {string} headRef
 * @property {string} headRepo
 * @property {string} repo
 */

/**
 * Real promotion: a pull request whose head repository is this repo, whose
 * head ref is exactly `test`, and whose base ref is `main`. A fork, a missing
 * head repository, and any other head ref stay on the full suite.
 *
 * @param {PromotionEvent} event
 * @returns {boolean}
 */
export function isSameRepoTestToMainPromotion(event) {
  if (event.eventName !== 'pull_request') return false;
  if (event.baseRef !== 'main') return false;
  if (event.headRef !== 'test') return false;
  if (event.repo.length === 0) return false;
  return event.headRepo === event.repo;
}

/**
 * Token the changes job compares. Reads EVENT_NAME, BASE_REF, HEAD_REF,
 * HEAD_REPO, and REPO from the environment.
 *
 * @returns {string}
 */
export function promotionSkipToken() {
  const skip = isSameRepoTestToMainPromotion({
    eventName: process.env.EVENT_NAME ?? '',
    baseRef: process.env.BASE_REF ?? '',
    headRef: process.env.HEAD_REF ?? '',
    headRepo: process.env.HEAD_REPO ?? '',
    repo: process.env.REPO ?? '',
  });
  return skip ? 'promote-pr' : 'continue';
}

/**
 * @param {string[]} files
 * @returns {boolean}
 */
export function shouldRunFullSuite(files) {
  if (files.length === 0) return true;
  return files.some((file) => !isCheapCopyPath(file));
}

/**
 * @param {string} file
 * @returns {boolean}
 */
export function isDsWorkflowPath(file) {
  return file === '.github/workflows/ds.yml';
}

/**
 * Showcase visual + showcase a11y (docs host, tokens, presentation).
 * @param {string} file
 * @returns {boolean}
 */
export function isShowcaseVisualPath(file) {
  if (isDsWorkflowPath(file)) return true;
  if (file.startsWith('packages/tokens/')) return true;
  if (file.startsWith('packages/presentation/')) return true;
  if (file === 'apps/docs' || file.startsWith('apps/docs/')) return true;
  if (file.startsWith('design-system/')) return true;
  if (file === 'e2e/showcase-visual.e2e.ts') return true;
  if (file.startsWith('e2e/__snapshots__/showcase-visual.e2e.ts/')) return true;
  if (file === 'e2e/showcase-a11y.e2e.ts') return true;
  if (file === 'e2e/showcase-matrix.e2e.ts') return true;
  return false;
}

/**
 * Marketing axe / Lighthouse job in ds.yml.
 * @param {string} file
 * @returns {boolean}
 */
export function isMarketingA11yPath(file) {
  if (isDsWorkflowPath(file)) return true;
  if (file === 'apps/marketing' || file.startsWith('apps/marketing/')) return true;
  if (file === 'e2e/marketing-a11y.e2e.ts') return true;
  return false;
}

/**
 * @param {string[]} files
 * @returns {{ showcase: boolean, marketing: boolean, tokens: boolean, presentation: boolean, adherence: boolean }}
 */
export function classifyDsPaths(files) {
  const workflow = files.some((file) => isDsWorkflowPath(file));
  const showcase = workflow || files.some((file) => isShowcaseVisualPath(file));
  const marketing = workflow || files.some((file) => isMarketingA11yPath(file));
  const tokens =
    workflow || files.some((file) => file === 'packages/tokens' || file.startsWith('packages/tokens/'));
  const presentation =
    workflow ||
    files.some((file) => file === 'packages/presentation' || file.startsWith('packages/presentation/'));
  return {
    showcase,
    marketing,
    tokens,
    presentation,
    adherence: showcase || marketing,
  };
}

/**
 * @param {string} raw
 * @returns {string[]}
 */
export function parseChangedFiles(raw) {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * CI mode parser. Unlike parseChangedFiles it does not trim, so leading or
 * trailing whitespace stays part of the path and fails closed. Returns null
 * when a blank line sits between entries (malformed list).
 *
 * @param {string} raw
 * @returns {({ status: string, path: string, previousPath: string } | null)[] | null}
 */
export function parseCiChangedFiles(raw) {
  const lines = raw.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.some((line) => line.length === 0)) return null;
  return lines.map((line) => parseChangedFileLine(line));
}

/**
 * @param {string[]} files
 * @returns {string}
 */
export function formatCiOutputs(files) {
  const flags = classifySuiteFlags(files);
  // full_suite keeps its original meaning (false only for docs / copy only).
  // Entries carry a status: a rename, copy, unknown status, previous
  // filename, or unsafe path keeps full_suite true.
  const paths = Array.isArray(files)
    ? files.map((item) =>
        typeof item === 'string'
          ? item
          : item && typeof item === 'object' && Object.hasOwn(item, 'path')
            ? item.path
            : undefined,
      )
    : null;
  const plainStatuses =
    Array.isArray(files) &&
    files.every((item) => {
      if (typeof item === 'string') return true;
      if (item === null || typeof item !== 'object') return false;
      if (!Object.hasOwn(item, 'status') || !Object.hasOwn(item, 'path')) return false;
      const previousPath = Object.hasOwn(item, 'previousPath') ? (item.previousPath ?? '') : '';
      return (
        PLAIN_STATUSES.has(item.status) && previousPath === '' && isSafeRepoPath(item.path)
      );
    });
  const fullSuite =
    paths === null || !plainStatuses || paths.some((file) => typeof file !== 'string')
      ? true
      : shouldRunFullSuite(paths);
  const lines = [`full_suite=${fullSuite}`];
  for (const key of SUITE_FLAGS) {
    lines.push(`${key}=${flags[key] === false ? 'false' : 'true'}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Fail-closed CI output used when the changed-file list could not be read.
 * @returns {string}
 */
export function formatCiOutputsAllTrue() {
  return `${['full_suite=true', ...SUITE_FLAGS.map((key) => `${key}=true`)].join('\n')}\n`;
}

/**
 * @param {string[]} files
 * @returns {string}
 */
export function formatDsOutputs(files) {
  const classified = classifyDsPaths(files);
  return [
    `showcase=${classified.showcase}`,
    `marketing=${classified.marketing}`,
    `tokens=${classified.tokens}`,
    `presentation=${classified.presentation}`,
    `adherence=${classified.adherence}`,
  ].join('\n');
}

async function readStdin() {
  const lines = [];
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    lines.push(line);
  }
  return lines.join('\n');
}

async function main() {
  if (process.argv.includes('--promotion-skip')) {
    process.stdout.write(`${promotionSkipToken()}\n`);
    return;
  }
  const mode = process.argv.includes('--ds') ? 'ds' : 'ci';
  const raw = await readStdin();
  let output;
  if (mode === 'ds') {
    output = formatDsOutputs(parseChangedFiles(raw));
  } else {
    const entries = parseCiChangedFiles(raw);
    output =
      entries === null || entries.some((entry) => entry === null)
        ? formatCiOutputsAllTrue()
        : formatCiOutputs(entries);
  }
  process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
}

const thisFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedFile === thisFile) {
  await main();
}
