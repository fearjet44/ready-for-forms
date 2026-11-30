import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createRepository, PostgresRepository } from '../../src/storage/index.js';

/**
 * Storage backends for the batch tests: a SQLite file (so "restart" can reopen it) and, when
 * TEST_DATABASE_URL is set, a throwaway Postgres schema. `open()` returns a fresh, migrated
 * repository; `reopen()` returns a new connection to the same data (a simulated restart).
 */
export function batchBackends() {
  const out = [
    {
      name: 'sqlite',
      create() {
        const dir = mkdtempSync(path.join(tmpdir(), 'r4f-batch-'));
        const dbPath = path.join(dir, 'batch.sqlite');
        return {
          open: async () => migrated(await createRepository({ dbPath })),
          dispose: async () => rmSync(dir, { recursive: true, force: true }),
        };
      },
    },
  ];
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    out.push({
      name: 'postgres',
      create() {
        const schema = `r4f_batch_${randomBytes(4).toString('hex')}`;
        let made = false;
        const admin = async (sql) => {
          const c = new pg.Client({ connectionString: url });
          await c.connect();
          try {
            await c.query(sql);
          } finally {
            await c.end();
          }
        };
        return {
          open: async () => {
            if (!made) await admin(`CREATE SCHEMA ${schema}`);
            made = true;
            return migrated(new PostgresRepository({ connectionString: url, schema, max: 10 }));
          },
          dispose: () => admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`),
        };
      },
    });
  }
  return out;
}

async function migrated(repo) {
  await repo.migrate();
  return repo;
}
