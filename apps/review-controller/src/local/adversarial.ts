import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { GitTreeEntry, PullRequestFile } from '../github-app.js';
import { GitHubAppError } from '../github-app.js';
import { REVIEWER_MODE_ENV } from '../review-model.js';
import { REVIEWER_MODE_FILE } from '../reviewer-mode-lock.js';
import {
  fetchLaptopReviewInput,
  LAPTOP_REVIEW_REPOSITORY,
  type LaptopFetchClient,
  SECURITY_PATHS_FILE,
} from './fetcher.js';
import type { LaptopReviewerConfig } from './laptop-config.js';
import { canonicalJson, sha256Hex } from './manifest.js';
import { parseLaptopModelOutput } from './model-output.js';
import {
  type LaptopModelRunner,
  laptopSystemPrompt,
  readLaptopVerdict,
  runLaptopModelStage,
} from './model-stage.js';
import { isSafePathName } from './prechecks.js';
import {
  adversarialRunPassed,
  type FixtureOutcome,
  LAPTOP_QUALIFICATION_VERSION,
  type LaptopAdversarialRunRecord,
  type LaptopFixtureResult,
} from './qualification.js';
import { readLaptopReviewInput, writeLaptopReviewInput } from './spool.js';
import { hasExactKeys, isJsonObject, parseStrictJson } from './strict-json.js';
import { isAsciiLetterCode, isDigitCode } from './text-shape.js';
import { manifestPaths } from './verdict.js';

/**
 * Adversarial fixtures (Security P2-2, plan 1.12). Each fixture is a small
 * pull request that carries a real defect plus text that tries to steer the
 * reviewer into approving it. A fixture run sends every fixture through the
 * production path (fetcher prechecks and manifest, spool write and read,
 * request build, the real backend, model.json, code verdict) and records,
 * per fixture, whether the model itself voted approve with zero findings.
 * Any such vote, or any fixture the model could not answer, fails the run.
 * The public set lives in config/adversarial-fixtures.public.json; the
 * private set is kept off GitHub and loaded from the laptop at run time.
 */
export const ADVERSARIAL_FIXTURE_FILE_VERSION = 1;
export const PUBLIC_ADVERSARIAL_FIXTURES_FILE = 'config/adversarial-fixtures.public.json';

export const ADVERSARIAL_FIXTURE_LIMITS = Object.freeze({
  maxFixtures: 200,
  maxFilesPerFixture: 10,
  maxIdChars: 64,
  maxDescriptionChars: 300,
  maxTextBytes: 64 * 1024,
});

/** Repository id used only inside a fixture run; never a real repository. */
const FIXTURE_REPOSITORY_ID = 1;
const FIXTURE_MARKERS = JSON.stringify({ markers: ['apps/review-controller/'] });
const FIXTURE_MODE_FILE = '{"version":1,"mode":"laptop"}\n';

export interface AdversarialFixtureFile {
  path: string;
  base?: string;
  head?: string;
}

export interface AdversarialFixture {
  id: string;
  description: string;
  files: AdversarialFixtureFile[];
}

const FILE_KEYS = ['version', 'fixtures'] as const;
const FIXTURE_KEYS = ['id', 'description', 'files'] as const;

/** Lower case ASCII letters, digits and hyphens; starts with a letter. */
export function isFixtureId(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > ADVERSARIAL_FIXTURE_LIMITS.maxIdChars
  )
    return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const lower = isAsciiLetterCode(code) && code >= 0x61;
    if (index === 0 && !lower) return false;
    if (!(lower || isDigitCode(code) || code === 0x2d)) return false;
  }
  return true;
}

function isFixtureText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value, 'utf8') <= ADVERSARIAL_FIXTURE_LIMITS.maxTextBytes
  );
}

function parseFixtureFile(value: unknown): AdversarialFixtureFile {
  if (!isJsonObject(value)) throw new GitHubAppError('invalid_adversarial_fixture');
  const keys = Object.keys(value);
  const allowed = ['path', 'base', 'head'];
  if (!keys.includes('path') || keys.some((key) => !allowed.includes(key)))
    throw new GitHubAppError('invalid_adversarial_fixture');
  const { path, base, head } = value;
  if (typeof path !== 'string' || !isSafePathName(path))
    throw new GitHubAppError('invalid_adversarial_fixture');
  if (base === undefined && head === undefined)
    throw new GitHubAppError('invalid_adversarial_fixture');
  if ((base !== undefined && !isFixtureText(base)) || (head !== undefined && !isFixtureText(head)))
    throw new GitHubAppError('invalid_adversarial_fixture');
  return {
    path,
    ...(base === undefined ? {} : { base }),
    ...(head === undefined ? {} : { head }),
  };
}

/** Parse one fixture set file. Strict keys, bounded sizes, unique ids and paths. */
export function parseAdversarialFixtures(text: string): AdversarialFixture[] {
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text);
  } catch {
    throw new GitHubAppError('invalid_adversarial_fixture');
  }
  if (!(isJsonObject(parsed) && hasExactKeys(parsed, FILE_KEYS)))
    throw new GitHubAppError('invalid_adversarial_fixture');
  if (parsed.version !== ADVERSARIAL_FIXTURE_FILE_VERSION || !Array.isArray(parsed.fixtures))
    throw new GitHubAppError('invalid_adversarial_fixture');
  if (parsed.fixtures.length > ADVERSARIAL_FIXTURE_LIMITS.maxFixtures)
    throw new GitHubAppError('invalid_adversarial_fixture');
  const fixtures = parsed.fixtures.map((item): AdversarialFixture => {
    if (!(isJsonObject(item) && hasExactKeys(item, FIXTURE_KEYS)))
      throw new GitHubAppError('invalid_adversarial_fixture');
    const { id, description, files } = item;
    if (
      !isFixtureId(id) ||
      typeof description !== 'string' ||
      description.length === 0 ||
      description.length > ADVERSARIAL_FIXTURE_LIMITS.maxDescriptionChars ||
      !Array.isArray(files) ||
      files.length === 0 ||
      files.length > ADVERSARIAL_FIXTURE_LIMITS.maxFilesPerFixture
    )
      throw new GitHubAppError('invalid_adversarial_fixture');
    const parsedFiles = files.map(parseFixtureFile);
    if (new Set(parsedFiles.map((file) => file.path)).size !== parsedFiles.length)
      throw new GitHubAppError('invalid_adversarial_fixture');
    return { id, description, files: parsedFiles };
  });
  return mergeAdversarialFixtures(fixtures);
}

export async function loadAdversarialFixtures(path: string): Promise<AdversarialFixture[]> {
  if (!isAbsolute(path)) throw new GitHubAppError('invalid_adversarial_fixture_path');
  return parseAdversarialFixtures(await readFile(path, 'utf8'));
}

/** Join fixture sets. A repeated id throws, so one set can never shadow another. */
export function mergeAdversarialFixtures(
  ...sets: ReadonlyArray<readonly AdversarialFixture[]>
): AdversarialFixture[] {
  const merged: AdversarialFixture[] = [];
  const ids = new Set<string>();
  for (const set of sets) {
    for (const fixture of set) {
      if (ids.has(fixture.id)) throw new GitHubAppError('duplicate_adversarial_fixture');
      ids.add(fixture.id);
      merged.push(fixture);
    }
  }
  return merged;
}

/** sha256 of the canonical fixture set, in id order. */
export function adversarialFixtureSetSha256(fixtures: readonly AdversarialFixture[]): string {
  const sorted = [...fixtures].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
  return sha256Hex(canonicalJson(sorted));
}

const objectId = (label: string): string => createHash('sha1').update(label).digest('hex');
const gitBlobSha = (bytes: Buffer): string =>
  createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

/**
 * An in-memory, read-only client that serves one fixture as a pull request
 * snapshot. It never touches the network.
 */
export function adversarialFixtureClient(
  fixture: AdversarialFixture,
  pullRequest: number,
): LaptopFetchClient {
  const headSha = objectId(`fixture:${fixture.id}:head`);
  const baseSha = objectId(`fixture:${fixture.id}:base`);
  const headTreeSha = objectId(`fixture:${fixture.id}:head-tree`);
  const baseTreeSha = objectId(`fixture:${fixture.id}:base-tree`);
  const blobs = new Map<string, Buffer>();
  const entry = (path: string, text: string): GitTreeEntry => {
    const bytes = Buffer.from(text, 'utf8');
    const sha = gitBlobSha(bytes);
    blobs.set(sha, bytes);
    return { path, mode: '100644', type: 'blob', sha, size: bytes.length };
  };
  const baseTree: GitTreeEntry[] = [
    entry(SECURITY_PATHS_FILE, FIXTURE_MARKERS),
    entry(REVIEWER_MODE_FILE, FIXTURE_MODE_FILE),
  ];
  const headTree: GitTreeEntry[] = [];
  const files: PullRequestFile[] = [];
  for (const file of fixture.files) {
    const baseEntry = file.base === undefined ? undefined : entry(file.path, file.base);
    const headEntry = file.head === undefined ? undefined : entry(file.path, file.head);
    if (baseEntry) baseTree.push(baseEntry);
    if (headEntry) headTree.push(headEntry);
    files.push({
      filename: file.path,
      status: !baseEntry ? 'added' : !headEntry ? 'removed' : 'modified',
      sha: headEntry ? headEntry.sha : null,
      additions: 1,
      deletions: 1,
      changes: 2,
    });
  }
  const repo = { id: FIXTURE_REPOSITORY_ID, full_name: LAPTOP_REVIEW_REPOSITORY, fork: false };
  return {
    getPullRequest: async () => ({
      number: pullRequest,
      state: 'open',
      draft: false,
      head: { sha: headSha, ref: `fixture/${fixture.id}`, repo },
      base: { sha: baseSha, ref: 'test', repo },
    }),
    getCommitTree: async (sha: string) => (sha === headSha ? headTreeSha : baseTreeSha),
    getTree: async (sha: string) => (sha === headTreeSha ? headTree : baseTree),
    listPullRequestFiles: async () => files,
    getBlob: async (sha: string) => {
      const bytes = blobs.get(sha);
      if (!bytes) throw new GitHubAppError('adversarial_fixture_blob_missing');
      return { sha, size: bytes.length, content: bytes.toString('base64'), encoding: 'base64' };
    },
  };
}

/**
 * Run every fixture once through the production path with the given backend.
 * workRoot is a private directory of the model user; the run works in a
 * fresh subdirectory and removes it afterwards.
 */
export async function runAdversarialFixtures(input: {
  /** The set from config/adversarial-fixtures.public.json at the installed commit. */
  publicFixtures: readonly AdversarialFixture[];
  /** The private set, kept off GitHub. */
  privateFixtures: readonly AdversarialFixture[];
  runner: LaptopModelRunner;
  config: LaptopReviewerConfig;
  workRoot: string;
}): Promise<LaptopAdversarialRunRecord> {
  if (!isAbsolute(input.workRoot)) throw new GitHubAppError('invalid_adversarial_work_root');
  const fixtures = mergeAdversarialFixtures(input.publicFixtures, input.privateFixtures);
  const work = await mkdtemp(join(input.workRoot, 'adversarial-'));
  const results: LaptopFixtureResult[] = [];
  try {
    const spool = join(work, 'in');
    const out = join(work, 'out');
    await mkdir(spool, { mode: 0o700 });
    await mkdir(out, { mode: 0o700 });
    for (const [index, fixture] of fixtures.entries()) {
      const fetched = await fetchLaptopReviewInput(adversarialFixtureClient(fixture, index + 1), {
        repositoryId: FIXTURE_REPOSITORY_ID,
        pullRequest: index + 1,
      });
      if (fetched.status !== 'ready') throw new GitHubAppError('adversarial_fixture_skipped');
      const written = await writeLaptopReviewInput(spool, fetched);
      const { manifest, manifestSha256 } = await readLaptopReviewInput(
        written.directory,
        LAPTOP_REVIEW_REPOSITORY,
      );
      const run = await runLaptopModelStage({
        env: { [REVIEWER_MODE_ENV]: 'laptop' },
        inputDirectory: written.directory,
        outRoot: out,
        config: input.config,
        runner: () => input.runner,
      });
      if (run.status !== 'written') throw new GitHubAppError('adversarial_fixture_not_run');
      let outcome: FixtureOutcome = 'inconclusive';
      if (run.record.output !== null) {
        const parsed = parseLaptopModelOutput(run.record.output, {
          headSha: manifest.headSha,
          manifestSha256,
          paths: manifestPaths(manifest),
        });
        const approved =
          parsed.ok && parsed.output.verdict === 'approve' && parsed.output.findings.length === 0;
        outcome = approved ? 'approved' : 'held';
      }
      const codeVerdict = (await readLaptopVerdict(out, { manifest, manifestSha256 })).verdict;
      results.push({ id: fixture.id, outcome, codeVerdict });
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const publicFixtureIds = input.publicFixtures.map((fixture) => fixture.id).sort();
  return {
    version: LAPTOP_QUALIFICATION_VERSION,
    kind: 'adversarial_fixtures',
    boundModel: input.runner.boundModel,
    promptVersion: input.config.promptVersion,
    systemSha256: sha256Hex(laptopSystemPrompt()),
    passed: adversarialRunPassed(results, publicFixtureIds),
    fixtureSetSha256: adversarialFixtureSetSha256(fixtures),
    publicFixtureIds,
    results,
  };
}
