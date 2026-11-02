import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('generates from edited source through the maintained command and preserves migrations on compile failure', () => {
  const owner = fileURLToPath(new URL('../../', import.meta.url));
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'revealui-db-generate-'));
  const fixture = join(fixtureRoot, 'packages/db');
  try {
    mkdirSync(fixture, { recursive: true });
    const config = JSON.parse(readFileSync(join(owner, 'package.json'), 'utf8'));
    const workspace = JSON.parse(readFileSync(join(owner, '../../package.json'), 'utf8'));
    writeFileSync(
      join(fixture, 'package.json'),
      JSON.stringify({
        name: 'migration-generation-fixture',
        private: true,
        type: 'module',
        packageManager: workspace.packageManager,
        scripts: { build: config.scripts.build, 'db:generate': config.scripts['db:generate'] },
      }),
    );
    // Synthetic fixture uses the installed owner toolchain and its unchanged TS policy.
    symlinkSync(join(owner, '../../node_modules'), join(fixtureRoot, 'node_modules'), 'dir');
    symlinkSync(join(owner, 'node_modules'), join(fixture, 'node_modules'), 'dir');
    copyFileSync(join(owner, 'drizzle.config.ts'), join(fixture, 'drizzle.config.ts'));
    writeFileSync(
      join(fixture, 'tsconfig.json'),
      JSON.stringify({
        extends: join(owner, 'tsconfig.json'),
        compilerOptions: { rootDir: './src', outDir: './dist' },
        include: ['src/schema/index.ts'],
      }),
    );
    mkdirSync(join(fixture, 'src/schema'), { recursive: true });
    const schema = (extra: string) => `import { pgTable, text } from 'drizzle-orm/pg-core';
export const fixtureTable = pgTable('reviewed_fixture', { id: text('id').primaryKey(), ${extra} });\n`;
    const source = join(fixture, 'src/schema/index.ts');
    const run = (args: string[]) =>
      spawnSync('pnpm', args, {
        cwd: fixture,
        encoding: 'utf8',
        timeout: 20000,
        maxBuffer: 1024 * 1024,
        // Generation is offline; no real database endpoint enters this synthetic fixture.
        env: { ...process.env, POSTGRES_URL: '', DATABASE_URL: '' },
      });
    writeFileSync(source, schema(''));
    const initial = run(['build']);
    expect(initial.error).toBeUndefined();
    expect(initial.status, initial.stdout + initial.stderr).toBe(0);
    expect(readFileSync(join(fixture, 'dist/schema/index.js'), 'utf8')).not.toContain(
      'fresh_column',
    );

    writeFileSync(source, schema("fresh: text('fresh_column')"));
    const generated = run(['db:generate', '--name', 'source_freshness']);
    expect(generated.error).toBeUndefined();
    expect(generated.status, generated.stdout + generated.stderr).toBe(0);
    const migrations = join(fixture, 'migrations');
    const sqlFiles = readdirSync(migrations).filter((path) => path.endsWith('.sql'));
    expect(sqlFiles).toHaveLength(1);
    expect(sqlFiles.some((path) => path.endsWith('_source_freshness.sql'))).toBe(true);
    const sqlPath = sqlFiles[0];
    if (!sqlPath) throw new Error('Missing generated SQL');
    expect(readFileSync(join(migrations, sqlPath), 'utf8')).toContain('"fresh_column" text');
    const snapshot = () =>
      Object.fromEntries(
        readdirSync(migrations, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => {
            const path = join(entry.parentPath, entry.name);
            return [
              path.slice(migrations.length + 1),
              createHash('sha256').update(readFileSync(path)).digest('hex'),
            ];
          }),
      );
    const before = snapshot();
    writeFileSync(
      source,
      `${schema("fresh: text('fresh_column'), blocked: text('must_not_generate')")}export const invalid: number = 'type error';\n`,
    );
    const failed = run(['db:generate', '--name', 'blocked_schema']);
    expect(failed.error).toBeUndefined();
    expect(failed.status).not.toBe(0);
    expect(failed.stdout + failed.stderr).toContain('error TS');
    expect(snapshot()).toEqual(before);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}, 60000);
