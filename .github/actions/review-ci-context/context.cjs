'use strict';
const { readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
function positive(value) {
  if (!/^[1-9][0-9]*$/.test(String(value))) throw new Error('invalid CI identity');
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error('invalid CI identity');
  return number;
}
function sha(value) {
  if (!/^[a-f0-9]{40}$/.test(value)) throw new Error('invalid CI commit');
  return value;
}
function produce(env, event, commit) {
  const lines = commit.split('\n');
  const parents = lines.filter((line) => line.startsWith('parent ')).map((line) => sha(line.slice(7)));
  const trees = lines.filter((line) => line.startsWith('tree '));
  if (parents.length !== 2 || trees.length !== 1) throw new Error('CI requires a merge checkout');
  const pr = event.pull_request;
  if (!pr || pr.base?.repo?.id !== positive(env.GITHUB_REPOSITORY_ID)) throw new Error('invalid CI repository');
  return {
    schema: 'revealfleet-review-ci-context/v1',
    repositoryId: positive(env.GITHUB_REPOSITORY_ID),
    headRepositoryId: positive(pr.head?.repo?.id),
    pullRequest: positive(pr.number),
    runId: positive(env.GITHUB_RUN_ID),
    runAttempt: positive(env.GITHUB_RUN_ATTEMPT),
    workflowSha: sha(env.REVEALFLEET_WORKFLOW_SHA),
    baseSha: parents[0],
    headSha: parents[1],
    mergeSha: sha(env.GITHUB_SHA),
    treeSha: sha(trees[0].slice(5)),
  };
}
function main() {
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request') return;
  const git = (args) => execFileSync('/usr/bin/git', ['--no-replace-objects', '-c', 'safe.directory=*', ...args], {
    encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    maxBuffer: 64 * 1024,
  });
  const actual = git(['rev-parse', 'HEAD']).trim();
  if (actual !== sha(process.env.GITHUB_SHA)) throw new Error('CI checkout differs from event merge');
  const raw = readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8');
  if (Buffer.byteLength(raw) > 1024 * 1024) throw new Error('CI event too large');
  const context = produce(process.env, JSON.parse(raw), git(['cat-file', '-p', actual]));
  if (context.workflowSha !== context.mergeSha) throw new Error('CI workflow source differs from checkout');
  if (process.env.REVEALFLEET_SARIF_ID) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(process.env.REVEALFLEET_SARIF_ID))
      throw new Error('invalid CodeQL SARIF identity');
    context.sarifId = process.env.REVEALFLEET_SARIF_ID;
  }
  process.stdout.write(`REVEALFLEET_REVIEW_CI_CONTEXT ${JSON.stringify(context)}\n`);
}
if (require.main === module) main();
module.exports = { produce };
