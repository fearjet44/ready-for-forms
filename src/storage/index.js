import { PostgresRepository } from './postgres.js';
import { SqliteRepository } from './sqlite.js';

/**
 * Pick the storage backend: Postgres when DATABASE_URL is a postgres:// URL
 * (production), otherwise SQLite at DB_PATH (local dev/tests; ':memory:' ok).
 */
export async function createRepository({ databaseUrl = '', dbPath = ':memory:', schema } = {}) {
  if (databaseUrl) {
    if (!/^postgres(ql)?:\/\//i.test(databaseUrl)) {
      throw new Error('DATABASE_URL must be a postgres:// or postgresql:// URL (unset it to use SQLite via DB_PATH)');
    }
    return new PostgresRepository({ connectionString: databaseUrl, schema, max: Number(process.env.PG_POOL_MAX) || 5 });
  }
  return SqliteRepository.open({ dbPath });
}

export { PostgresRepository, SqliteRepository };
