import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { universalPostgresAdapter } from '../universal-postgres.js';

describe('explicit PGlite storage and lifetime', () => {
  let directory: string;
  let first: ReturnType<typeof universalPostgresAdapter>;
  let second: ReturnType<typeof universalPostgresAdapter>;
  let memoryFirst: ReturnType<typeof universalPostgresAdapter>;
  let memorySecond: ReturnType<typeof universalPostgresAdapter>;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'revealui-pglite-lifecycle-'));
    const dataDir = join(directory, 'database');
    first = universalPostgresAdapter({ provider: 'pglite', pgliteDataDir: dataDir });
    second = universalPostgresAdapter({ provider: 'pglite', pgliteDataDir: dataDir });
    memoryFirst = universalPostgresAdapter({ provider: 'pglite' });
    memorySecond = universalPostgresAdapter({ provider: 'pglite' });
    // WASM database startup belongs to fixture setup under the package's existing hook budget.
    for (const adapter of [first, memoryFirst, memorySecond]) await adapter.connect();
    await first.query('CREATE TABLE entries (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    for (const [adapter, id] of [
      [memoryFirst, 'first'],
      [memorySecond, 'second'],
    ] as const) {
      await adapter.query('CREATE TABLE entries (id TEXT PRIMARY KEY)');
      await adapter.query('INSERT INTO entries VALUES ($1)', [id]);
    }
  });

  afterAll(async () => {
    await Promise.all(
      [first, second, memoryFirst, memorySecond]
        .filter(Boolean)
        .map((adapter) => adapter.disconnect()),
    );
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('persists committed data across close and reopen and rolls back failed transactions', async () => {
    await first.transaction?.(async (tx) => {
      await tx.query('INSERT INTO entries VALUES ($1, $2)', ['committed', 'saved']);
    });
    await expect(
      first.transaction?.(async (tx) => {
        await tx.query('INSERT INTO entries VALUES ($1, $2)', ['rolled-back', 'discarded']);
        throw new Error('rollback requested');
      }),
    ).rejects.toThrow('rollback requested');
    await Promise.all([first.disconnect(), first.disconnect()]);
    await expect(first.query('SELECT * FROM entries')).rejects.toThrow('disconnected');
    await second.connect();
    expect((await second.query('SELECT * FROM entries ORDER BY id')).rows).toEqual([
      { id: 'committed', value: 'saved' },
    ]);
  });

  it('keeps independent adapters isolated within one worker and closes only the owner', async () => {
    await memoryFirst.disconnect();
    expect((await memorySecond.query('SELECT * FROM entries')).rows).toEqual([{ id: 'second' }]);
  });
});
