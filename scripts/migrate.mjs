// Apply pending SQL migrations to DATABASE_URL (Postgres) or DB_PATH (SQLite).
import { loadConfig } from '../src/config.js';
import { createRepository } from '../src/storage/index.js';

const { db } = loadConfig();
const repo = await createRepository(db);
try {
  const applied = await repo.migrate();
  console.log(`[migrate] ${repo.dialect}: ${applied.length ? `applied ${applied.join(', ')}` : 'up to date'}`);
} finally {
  await repo.close();
}
