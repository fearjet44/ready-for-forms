import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRepository, SqliteRepository } from '../src/storage/index.js';
import { repositoryContract } from './storage.contract.js';

repositoryContract('sqlite (:memory:)', () => createRepository({ dbPath: ':memory:' }));

describe('createRepository', () => {
  it('uses SQLite when DATABASE_URL is unset', async () => {
    const repo = await createRepository({ databaseUrl: '', dbPath: ':memory:' });
    assert.ok(repo instanceof SqliteRepository);
    await repo.close();
  });

  it('rejects non-postgres DATABASE_URLs', async () => {
    await assert.rejects(createRepository({ databaseUrl: 'mysql://x' }), /postgres/);
  });

  it('persists to a DB_PATH file across reopen', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'r4f-'));
    try {
      const dbPath = path.join(dir, 'nested', 'dev.sqlite');
      let repo = await createRepository({ dbPath });
      await repo.migrate();
      await repo.configureSerialScope({ scope: 'N123AB', prefix: 'X', padding: 2, startNumber: 10 });
      await repo.allocateSerial({ scope: 'N123AB' });
      await repo.close();

      repo = await createRepository({ dbPath });
      assert.deepEqual(await repo.migrate(), []);
      assert.equal((await repo.allocateSerial({ scope: 'N123AB' })).formatted, 'X11');
      await repo.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
