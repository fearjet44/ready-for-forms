// Runs the repository contract against a real Postgres when TEST_DATABASE_URL
// is set (e.g. postgres://user:pass@localhost:5432/r4f_test). Each run uses a
// throwaway schema that is dropped afterwards.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PostgresRepository } from '../src/storage/postgres.js';
import { repositoryContract } from './storage.contract.js';

const url = process.env.TEST_DATABASE_URL;

if (!url) {
  describe('repository contract: postgres', () => {
    it('skipped: set TEST_DATABASE_URL to run Postgres tests', { skip: true }, () => {});
  });
} else {
  const schemas = [];
  const admin = () => new pg.Client({ connectionString: url });

  async function openIsolated() {
    const schema = `r4f_test_${randomBytes(4).toString('hex')}`;
    const c = admin();
    await c.connect();
    await c.query(`CREATE SCHEMA ${schema}`);
    await c.end();
    schemas.push(schema);
    return new PostgresRepository({ connectionString: url, schema, max: 10 });
  }

  async function dropSchema(repo) {
    await repo.close();
    const c = admin();
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS ${repo.schema} CASCADE`);
    await c.end();
  }

  repositoryContract('postgres', openIsolated, dropSchema);

  describe('postgres specifics', () => {
    it('serializes allocations across independent pools (simulated app instances)', async () => {
      const a = await openIsolated();
      const b = new PostgresRepository({ connectionString: url, schema: a.schema, max: 10 });
      try {
        await Promise.all([a.migrate(), b.migrate()]);
        await a.configureSerialScope({ scope: 'N123AB', prefix: 'P', padding: 4, startNumber: 1 });
        const all = await Promise.all(
          Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).allocateSerial({ scope: 'N123AB' })),
        );
        const numbers = all.map((s) => s.number).sort((x, y) => x - y);
        assert.deepEqual(numbers, Array.from({ length: 40 }, (_, i) => i + 1));
        assert.equal((await a.getSerialScope('N123AB')).nextNumber, 41);
        const report = await a.verifyAuditChain();
        assert.equal(report.ok, true);
        assert.equal(report.brokenAt, null);
        assert.ok(report.chained >= 41);
      } finally {
        await b.close();
        await dropSchema(a);
      }
    });

    it('a failed allocation transaction does not consume a number', async () => {
      const repo = await openIsolated();
      try {
        await repo.migrate();
        await repo.configureSerialScope({ scope: 'N456CD', startNumber: 1 });
        await assert.rejects(repo.allocateSerial({ scope: 'N456CD', submissionId: 987654 }));
        assert.equal((await repo.allocateSerial({ scope: 'N456CD' })).number, 1);
      } finally {
        await dropSchema(repo);
      }
    });
  });
}
