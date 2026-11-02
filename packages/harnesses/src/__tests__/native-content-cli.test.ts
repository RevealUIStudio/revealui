import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import {
  checkManager,
  ManagerSchema,
  managerTransitionSha256,
  planManagerTransition,
  writeManager,
} from '../manager/index.js';
import { MANAGER_MAX_FILE_BYTES, MANAGER_MAX_PLAN_BYTES } from '../manager/schema.js';

async function transitionCli(root: string, args: string[]) {
  const loader = new URL('../../../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
  const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', loader, cli, 'manager', 'transition', ...args, '--project', root],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15000,
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) => done({ code, stdout, stderr }));
  });
}

it('rejects a compact-valid but oversized UTF-8 preview without a partial artifact or digest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'revealui-transition-serialized-bound-'));
  try {
    writeManager(root, ManagerSchema.parse({ adapters: [{ id: 'revdev' }] }));
    mkdirSync(join(root, '.revealui/content/rules'), { recursive: true });
    const claims = [
      '.revealui/content/rules/biome.md',
      '.revealui/content/rules/agent-dispatch.md',
    ];
    for (const path of claims) writeFileSync(join(root, path), '');
    // Multibyte text makes character count insufficient as an artifact byte bound.
    writeFileSync(join(root, '.revealui/content/rules/project-custom.md'), '界'.repeat(600000));
    const request = { adapters: ['revdev'] as const, claimPaths: claims };
    const baseline = planManagerTransition(root, { ...request, adapters: [...request.adapters] });
    // Each NUL occurs in both before and canonical-input text, escaping to 12 bytes.
    const count = Math.floor(
      (MANAGER_MAX_PLAN_BYTES - 128 - Buffer.byteLength(JSON.stringify(baseline))) / 12,
    );
    const firstCount = Math.min(count, MANAGER_MAX_FILE_BYTES);
    const first = claims[0];
    const second = claims[1];
    if (!(first && second)) throw new Error('Missing fixture claim');
    writeFileSync(join(root, first), '\0'.repeat(firstCount));
    writeFileSync(join(root, second), '\0'.repeat(count - firstCount));
    const plan = planManagerTransition(root, { ...request, adapters: [...request.adapters] });
    expect(Buffer.byteLength(JSON.stringify(plan))).toBeLessThanOrEqual(MANAGER_MAX_PLAN_BYTES);
    const pretty = `${JSON.stringify(plan, null, 2)}\n`;
    expect(pretty.length).toBeLessThan(MANAGER_MAX_PLAN_BYTES);
    expect(Buffer.byteLength(pretty)).toBeGreaterThan(MANAGER_MAX_PLAN_BYTES);
    const config = readFileSync(join(root, '.revealui/manager.json'), 'utf8');
    const result = await transitionCli(root, [
      'plan',
      '--adapters',
      'revdev',
      ...claims.flatMap((path) => ['--claim', path]),
    ]);
    expect(result).toMatchObject({ code: 1, stdout: '' });
    expect(result.stderr).toContain('Serialized manager review exceeds total byte limit');
    expect(result.stderr).not.toContain('Review SHA-256');
    expect(readFileSync(join(root, '.revealui/manager.json'), 'utf8')).toBe(config);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it('exposes native review and apply with a separate digest through the real CLI', async () => {
  const root = mkdtempSync(join(tmpdir(), 'revealui-transition-cli-'));
  try {
    writeManager(root, ManagerSchema.parse({ adapters: [{ id: 'revdev' }] }));
    const configPath = join(root, '.revealui/manager.json');
    const before = readFileSync(configPath, 'utf8');
    const result = await transitionCli(root, ['plan', '--adapters', 'revealui-agent,revdev']);
    expect(result.code).toBe(0);
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    const plan = JSON.parse(result.stdout);
    const digest = managerTransitionSha256(plan);
    expect(result.stderr).toBe(`Review SHA-256: ${digest}\n`);
    const path = join(root, 'review.json');
    writeFileSync(path, result.stdout);
    const fifo = join(root, 'review.fifo');
    execFileSync('mkfifo', [fifo]);
    const blocked = await transitionCli(root, ['apply', '--plan', fifo, '--reviewed-sha', digest]);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain('regular file');
    const alias = join(root, 'review-link.json');
    symlinkSync(path, alias);
    const linked = await transitionCli(root, ['apply', '--plan', alias, '--reviewed-sha', digest]);
    expect(linked.code).toBe(1);
    const missing = await transitionCli(root, ['apply', '--plan', path]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('separately reviewed');
    const unknown = await transitionCli(root, [
      'apply',
      '--plan',
      path,
      '--reviewed-sha',
      digest,
      '--force',
      'true',
    ]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('Unknown transition option');
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    const applied = await transitionCli(root, ['apply', '--plan', path, '--reviewed-sha', digest]);
    expect(applied).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(applied.stdout).reviewedSha256).toBe(digest);
    expect(checkManager(root).errors).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

it('rejects retired direct content pull before fetching or writing', async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ definitions: [] }));
  });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const loader = new URL('../../../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
    const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
    const result = await new Promise<{ code: number | null; stderr: string }>((done, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', loader, cli, 'content', 'pull', '--url', `http://127.0.0.1:${address.port}`],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
          timeout: 10000,
        },
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.once('error', reject);
      child.once('close', (code) => done({ code, stderr }));
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Direct v1 content pull is retired');
    expect(requests).toBe(0);
  } finally {
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
  }
}, 15000);
