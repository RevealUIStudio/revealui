/**
 * @revealui/config - Database Configuration Module
 */

export interface DatabaseConfig {
  url: string;
  connectionString: string;
}

/** Resolve aliases for one database. Distinct roles must use explicit client configuration. */
export function getDatabaseConfig(env: {
  POSTGRES_URL?: string;
  DATABASE_URL?: string;
}): DatabaseConfig {
  if (env.POSTGRES_URL && env.DATABASE_URL && env.POSTGRES_URL !== env.DATABASE_URL) {
    // Never include URLs: these commonly contain credentials.
    throw new Error(
      'POSTGRES_URL and DATABASE_URL conflict. Set one URL or use identical aliases; configure distinct database roles explicitly.',
    );
  }
  const url = env.POSTGRES_URL || env.DATABASE_URL || '';

  return {
    url,
    connectionString: url,
  };
}
