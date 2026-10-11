import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createPool } from './pool.js';
import { reviewControllerSchema } from './schema/internal/review-controller.js';

export {
  reviewControllerPublisherJournal,
  reviewControllerSchema,
  reviewControllerShadowObservations,
  reviewControllerSignedReceipts,
  reviewControllerWebhookInbox,
} from './schema/internal/review-controller.js';

export type ReviewControllerDatabase = ReturnType<typeof createReviewControllerDatabase>['db'];

/** A dedicated pool and Drizzle client for the isolated review controller store. */
export function createReviewControllerDatabase(connectionString: string) {
  if (!connectionString.trim()) throw new Error('review_controller_database_url_required');
  const pool = createPool({ connectionString, max: 5 });
  const db = drizzle(pool, { schema: reviewControllerSchema });
  return { db, close: () => pool.end() };
}

/** Evaluated on the actual connection, never inferred from a URL or caller claim. */
export const publisherDatabaseAuthority = {
  database_name: sql<string>`current_database()`,
  allowed: sql<boolean>`current_user = 'revealfleet-publisher'
  AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND
    (NOT rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
  AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = current_user))
  AND NOT has_database_privilege(current_user, current_database(), 'CREATE')
  AND NOT has_database_privilege(current_user, current_database(), 'TEMPORARY')
  AND NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
    AND (nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
      OR has_schema_privilege(current_user, oid, 'CREATE')))
  AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND
      (p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) OR
       (p.prosecdef AND has_function_privilege(current_user, p.oid, 'EXECUTE'))))
  AND NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','S','f') AND
      (c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) OR
       (c.oid <> 'public.review_controller_publisher_journal'::regclass AND
        (has_table_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege(current_user, c.oid, a.attname, 'SELECT,INSERT,UPDATE,REFERENCES'))))))
  AND has_table_privilege(current_user, 'public.review_controller_publisher_journal', 'SELECT')
  AND has_table_privilege(current_user, 'public.review_controller_publisher_journal', 'INSERT')
  AND has_column_privilege(current_user, 'public.review_controller_publisher_journal', 'state', 'UPDATE')
  AND has_column_privilege(current_user, 'public.review_controller_publisher_journal', 'stage', 'UPDATE')
  AND has_column_privilege(current_user, 'public.review_controller_publisher_journal', 'updated_at', 'UPDATE')
  AND NOT has_column_privilege(current_user, 'public.review_controller_publisher_journal', 'submission_key', 'UPDATE')
  AND NOT has_column_privilege(current_user, 'public.review_controller_publisher_journal', 'manifest_sha256', 'UPDATE')
  AND NOT has_table_privilege(current_user, 'public.review_controller_publisher_journal', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
  AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.review_controller_publisher_journal'::regclass
    AND tgname = 'review_controller_publisher_transition' AND tgenabled = 'O')
`,
};

// Transaction recovery and the process lifetime lease share the same namespace.
export const publisherRecoveryLease = sql<boolean>`pg_try_advisory_xact_lock(1791561600, 3)`;

/** Same owning pool/Drizzle primitive, with a pinned session for the publisher.
 * The advisory lease and all journal writes share one connection. If it dies,
 * no pool reconnect can resume publication without reacquiring and recovering.
 */
export async function openPublisherDatabase(connectionString: string, onLost: () => void) {
  if (!connectionString.trim()) throw new Error('publisher_database_url_required');
  const pool = createPool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 30_000,
    queryTimeoutMillis: 30_000,
    statementTimeoutMillis: 30_000,
  });
  const client = await pool.connect().catch(async () => {
    await pool.end();
    throw new Error('publisher_database_unavailable');
  });
  client.on('error', onLost);
  const db = drizzle(client, { schema: reviewControllerSchema });
  const close = async () => {
    client.off('error', onLost);
    client.release(true);
    await pool.end();
  };
  try {
    const result = await db
      .select(publisherDatabaseAuthority)
      .from(sql`pg_catalog.pg_roles`)
      .where(sql`rolname = current_user`);
    if (result[0]?.allowed !== true || result[0]?.database_name !== 'revealfleet-publisher')
      throw new Error('publisher_database_authority_denied');
    const lease = await db
      .select({ owned: sql<boolean>`pg_try_advisory_lock(1791561600, 3)` })
      .from(sql`pg_catalog.pg_roles`)
      .where(sql`rolname = current_user`);
    if (lease[0]?.owned !== true) throw new Error('publisher_runtime_already_active');
    return { db, close };
  } catch {
    await close();
    throw new Error('publisher_database_startup_denied');
  }
}
