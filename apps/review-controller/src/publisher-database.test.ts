import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { publisherDatabaseAuthority, reviewControllerSchema } from '@revealui/db/review-controller';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { expect, it } from 'vitest';

it('checks effective publisher grants and denies controller tables, elevated roles, mutation and disabled triggers', async () => {
  const client = new PGlite();
  try {
    await client.exec(
      await readFile(
        new URL('../migrations/0003_review_controller_publisher_journal.sql', import.meta.url),
        'utf8',
      ),
    );
    // Synthetic isolated database and principals; never a provisioned runtime.
    await client.exec(`
      CREATE ROLE "revealfleet-publisher" LOGIN;
      CREATE ROLE synthetic_controller;
      CREATE TABLE controller_private (secret text);
      CREATE SCHEMA synthetic_private;
      CREATE TABLE synthetic_private.review_controller_publisher_journal (secret text);
      REVOKE ALL ON DATABASE postgres FROM PUBLIC;
      GRANT CONNECT ON DATABASE postgres TO "revealfleet-publisher";
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT USAGE ON SCHEMA public TO "revealfleet-publisher";
      GRANT USAGE ON SCHEMA synthetic_private TO "revealfleet-publisher";
      GRANT SELECT, INSERT ON review_controller_publisher_journal TO "revealfleet-publisher";
      GRANT UPDATE (stage, state, updated_at) ON review_controller_publisher_journal TO "revealfleet-publisher";
    `);
    const db = drizzle(client, { schema: reviewControllerSchema });
    const allowed = async () => {
      await client.exec('SET ROLE "revealfleet-publisher"');
      try {
        return (
          await db
            .select(publisherDatabaseAuthority)
            .from(sql`pg_catalog.pg_roles`)
            .where(sql`rolname = current_user`)
        )[0]?.allowed;
      } finally {
        await client.exec('RESET ROLE');
      }
    };
    expect(await allowed()).toBe(true);
    for (const [grant, revoke] of [
      [
        'GRANT SELECT ON synthetic_private.review_controller_publisher_journal TO "revealfleet-publisher"',
        'REVOKE SELECT ON synthetic_private.review_controller_publisher_journal FROM "revealfleet-publisher"',
      ],
      [
        'GRANT SELECT (secret) ON controller_private TO "revealfleet-publisher"',
        'REVOKE SELECT (secret) ON controller_private FROM "revealfleet-publisher"',
      ],
      [
        'GRANT SELECT ON controller_private TO "revealfleet-publisher"',
        'REVOKE SELECT ON controller_private FROM "revealfleet-publisher"',
      ],
      [
        'GRANT UPDATE (manifest_sha256) ON review_controller_publisher_journal TO "revealfleet-publisher"',
        'REVOKE UPDATE (manifest_sha256) ON review_controller_publisher_journal FROM "revealfleet-publisher"',
      ],
      [
        'GRANT DELETE ON review_controller_publisher_journal TO "revealfleet-publisher"',
        'REVOKE DELETE ON review_controller_publisher_journal FROM "revealfleet-publisher"',
      ],
      [
        'GRANT synthetic_controller TO "revealfleet-publisher"',
        'REVOKE synthetic_controller FROM "revealfleet-publisher"',
      ],
      [
        'ALTER ROLE "revealfleet-publisher" CREATEDB',
        'ALTER ROLE "revealfleet-publisher" NOCREATEDB',
      ],
      [
        'GRANT CREATE ON SCHEMA public TO "revealfleet-publisher"',
        'REVOKE CREATE ON SCHEMA public FROM "revealfleet-publisher"',
      ],
      [
        'ALTER TABLE review_controller_publisher_journal DISABLE TRIGGER review_controller_publisher_transition',
        'ALTER TABLE review_controller_publisher_journal ENABLE TRIGGER review_controller_publisher_transition',
      ],
    ]) {
      await client.exec(grant);
      expect(await allowed()).toBe(false);
      await client.exec(revoke);
      expect(await allowed()).toBe(true);
    }
    await client.exec('SET ROLE "revealfleet-publisher"');
    await expect(client.exec('SELECT * FROM controller_private')).rejects.toThrow(
      'permission denied',
    );
    await expect(client.exec('DELETE FROM review_controller_publisher_journal')).rejects.toThrow(
      'permission denied',
    );
    await expect(client.exec('TRUNCATE review_controller_publisher_journal')).rejects.toThrow(
      'permission denied',
    );
    await client.exec('RESET ROLE');
    expect(
      (
        await db
          .select(publisherDatabaseAuthority)
          .from(sql`pg_catalog.pg_roles`)
          .where(sql`rolname = current_user`)
      )[0]?.allowed,
    ).toBe(false);
  } finally {
    await client.close();
  }
});
