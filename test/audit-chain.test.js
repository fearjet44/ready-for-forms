import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { canonicalJson, computeAuditEntryHash, verifyAuditEntries } from '../src/storage/audit-chain.js';
import { createRepository } from '../src/storage/index.js';
import { batchBackends } from './batch/backends.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

describe('audit chain pure unit helpers', () => {
  it('canonicalJson sorts root & nested keys, preserves array order, and normalizes Date/undefined', () => {
    const a = canonicalJson({
      z: 1,
      a: { y: true, x: undefined, b: [3, 1, { d: 4, c: 2 }] },
      ts: new Date('2026-12-05T12:00:00.000Z'),
    });
    const b = canonicalJson({
      ts: '2026-12-05T12:00:00.000Z',
      a: { b: [3, 1, { c: 2, d: 4 }], y: true },
      z: 1,
    });
    assert.equal(a, b);
    assert.equal(a, '{"a":{"b":[3,1,{"c":2,"d":4}],"y":true},"ts":"2026-12-05T12:00:00.000Z","z":1}');
    assert.equal(canonicalJson(undefined), 'null');
  });

  it('computeAuditEntryHash is sensitive to every hashed field', () => {
    const base = {
      prevHash: 'a'.repeat(64),
      occurredAt: '2026-12-05T12:00:00.000Z',
      actorUserId: 7,
      action: 'serial.issue',
      entityType: 'serial',
      entityId: 'N123AB:1',
      details: { formatted: 'N123AB-0001' },
    };
    const h = computeAuditEntryHash(base);
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.notEqual(computeAuditEntryHash({ ...base, prevHash: null }), h);
    assert.notEqual(computeAuditEntryHash({ ...base, occurredAt: '2026-12-05T12:00:00.001Z' }), h);
    assert.notEqual(computeAuditEntryHash({ ...base, actorUserId: 8 }), h);
    assert.notEqual(computeAuditEntryHash({ ...base, action: 'serial.void' }), h);
    assert.notEqual(computeAuditEntryHash({ ...base, entityType: 'submission' }), h);
    assert.notEqual(computeAuditEntryHash({ ...base, entityId: 'N123AB:2' }), h);
    assert.notEqual(computeAuditEntryHash({ ...base, details: { formatted: 'N123AB-0002' } }), h);
  });

  it('verifyAuditEntries handles empty, legacy prefix, mid-chain nulls, and tampering', () => {
    assert.deepEqual(verifyAuditEntries([]), {
      ok: true,
      total: 0,
      checked: 0,
      chained: 0,
      legacy: 0,
      headId: null,
      headHash: null,
      brokenAt: null,
    });

    const leg1 = { id: 1, occurredAt: '2026-11-01T00:00:00.000Z', actorUserId: null, action: 'legacy.1', entityType: 'x', entityId: null, details: {}, prevHash: null, entryHash: null };
    const leg2 = { id: 2, occurredAt: '2026-11-02T00:00:00.000Z', actorUserId: 1, action: 'legacy.2', entityType: 'x', entityId: '2', details: { a: 1 }, prevHash: null, entryHash: null };
    assert.equal(verifyAuditEntries([leg1, leg2]).ok, true);
    assert.equal(verifyAuditEntries([leg1, leg2]).legacy, 2);

    const row3Fields = { id: 3, occurredAt: '2026-12-05T00:00:00.000Z', actorUserId: 1, action: 'new.1', entityType: 'x', entityId: '3', details: { ok: true }, prevHash: null };
    const row3 = { ...row3Fields, entryHash: computeAuditEntryHash(row3Fields) };
    const row4Fields = { id: 4, occurredAt: '2026-12-05T00:01:00.000Z', actorUserId: 1, action: 'new.2', entityType: 'x', entityId: '4', details: {}, prevHash: row3.entryHash };
    const row4 = { ...row4Fields, entryHash: computeAuditEntryHash(row4Fields) };

    const mixed = verifyAuditEntries([leg1, leg2, row3, row4]);
    assert.deepEqual(mixed, {
      ok: true,
      total: 4,
      checked: 4,
      chained: 2,
      legacy: 2,
      headId: 4,
      headHash: row4.entryHash,
      brokenAt: null,
    });

    // Stray prevHash on legacy NULL entryHash row fails
    const strayLegacy = verifyAuditEntries([{ ...leg1, prevHash: '0'.repeat(64) }]);
    assert.equal(strayLegacy.ok, false);
    assert.equal(strayLegacy.brokenAt.reason, 'missing_entry_hash');

    // Mid-chain NULL entryHash fails
    const midNull = verifyAuditEntries([row3, { ...leg2, id: 99 }, row4]);
    assert.equal(midNull.ok, false);
    assert.equal(midNull.total, 3);
    assert.equal(midNull.brokenAt.id, 99);
    assert.equal(midNull.brokenAt.reason, 'missing_entry_hash');

    // Deleted genesis row breaks at row4
    const deletedGenesis = verifyAuditEntries([row4]);
    assert.equal(deletedGenesis.ok, false);
    assert.equal(deletedGenesis.brokenAt.id, 4);
    assert.equal(deletedGenesis.brokenAt.reason, 'prev_hash_mismatch');

    // Modified field breaks entry hash
    const modifiedField = verifyAuditEntries([row3, { ...row4, details: { tampered: true } }]);
    assert.equal(modifiedField.ok, false);
    assert.equal(modifiedField.brokenAt.id, 4);
    assert.equal(modifiedField.brokenAt.reason, 'entry_hash_mismatch');

    // Modified entryHash fails
    const modifiedHash = verifyAuditEntries([{ ...row3, entryHash: 'f'.repeat(64) }]);
    assert.equal(modifiedHash.ok, false);
    assert.equal(modifiedHash.brokenAt.reason, 'entry_hash_mismatch');
  });
});

async function dropOrDisableAuditTriggers(repo) {
  if (repo.dialect === 'postgres') {
    await repo._raw('ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only');
  } else {
    await repo._raw('DROP TRIGGER IF EXISTS audit_log_no_update');
    await repo._raw('DROP TRIGGER IF EXISTS audit_log_no_delete');
  }
}

for (const backend of batchBackends()) {
  describe(`audit chain integration & /api/audit/verify (${backend.name})`, () => {
    const p = (i) => (backend.name === 'postgres' ? `$${i}` : '?');

    it('supports legacy unchained prefix rows followed by valid chained rows', async () => {
      const store = backend.create();
      const repo = await store.open();
      try {
        await repo._raw(
          `INSERT INTO audit_log (occurred_at, action, entity_type, entity_id, details, prev_hash, entry_hash)
           VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, NULL, NULL)`,
          ['2026-11-01T00:00:00.000Z', 'legacy.one', 'legacy', '1', '{"v":1}'],
        );
        await repo._raw(
          `INSERT INTO audit_log (occurred_at, action, entity_type, entity_id, details, prev_hash, entry_hash)
           VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, NULL, NULL)`,
          ['2026-11-02T00:00:00.000Z', 'legacy.two', 'legacy', '2', '{"v":2}'],
        );
        const c1 = await repo.appendAudit({ action: 'chain.one', entityType: 'test', entityId: '3', details: { ok: true } });
        const c2 = await repo.appendAudit({ action: 'chain.two', entityType: 'test', entityId: '4', details: { ok: false } });
        assert.equal(c1.prevHash, null);
        assert.equal(c2.prevHash, c1.entryHash);

        const report = await repo.verifyAuditChain();
        assert.deepEqual(report, {
          ok: true,
          total: 4,
          checked: 4,
          chained: 2,
          legacy: 2,
          headId: c2.id,
          headHash: c2.entryHash,
          brokenAt: null,
        });
      } finally {
        await repo.close();
        await store.dispose();
      }
    });

    it('rejects a mid-chain NULL entry_hash after chained rows', async () => {
      const store = backend.create();
      const repo = await store.open();
      try {
        await repo.appendAudit({ action: 'chain.one', entityType: 'test', entityId: '1' });
        await repo._raw(
          `INSERT INTO audit_log (occurred_at, action, entity_type, entity_id, details, prev_hash, entry_hash)
           VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, NULL, NULL)`,
          ['2026-12-05T12:00:00.000Z', 'injected.null', 'test', '2', '{}'],
        );
        const report = await repo.verifyAuditChain();
        assert.equal(report.ok, false);
        assert.equal(report.total, 2);
        assert.equal(report.chained, 1);
        assert.equal(report.brokenAt.reason, 'missing_entry_hash');
      } finally {
        await repo.close();
        await store.dispose();
      }
    });

    it('detects row tampering, deleted middle rows, and deleted genesis rows', async () => {
      // Case 1: tampered details in middle row
      {
        const store = backend.create();
        const repo = await store.open();
        try {
          const r1 = await repo.appendAudit({ action: 'a.1', entityType: 't', entityId: '1', details: { n: 1 } });
          const r2 = await repo.appendAudit({ action: 'a.2', entityType: 't', entityId: '2', details: { n: 2 } });
          await repo.appendAudit({ action: 'a.3', entityType: 't', entityId: '3', details: { n: 3 } });
          await dropOrDisableAuditTriggers(repo);
          await repo._raw(`UPDATE audit_log SET details = ${p(1)} WHERE id = ${p(2)}`, ['{"n":999}', r2.id]);
          const report = await repo.verifyAuditChain();
          assert.equal(report.ok, false);
          assert.equal(report.total, 3);
          assert.equal(report.chained, 1);
          assert.equal(report.headId, r1.id);
          assert.equal(report.brokenAt.id, r2.id);
          assert.equal(report.brokenAt.reason, 'entry_hash_mismatch');
        } finally {
          await repo.close();
          await store.dispose();
        }
      }

      // Case 2: deleted middle row
      {
        const store = backend.create();
        const repo = await store.open();
        try {
          await repo.appendAudit({ action: 'a.1', entityType: 't', entityId: '1' });
          const r2 = await repo.appendAudit({ action: 'a.2', entityType: 't', entityId: '2' });
          const r3 = await repo.appendAudit({ action: 'a.3', entityType: 't', entityId: '3' });
          await dropOrDisableAuditTriggers(repo);
          await repo._raw(`DELETE FROM audit_log WHERE id = ${p(1)}`, [r2.id]);
          const report = await repo.verifyAuditChain();
          assert.equal(report.ok, false);
          assert.equal(report.total, 2);
          assert.equal(report.chained, 1);
          assert.equal(report.brokenAt.id, r3.id);
          assert.equal(report.brokenAt.reason, 'prev_hash_mismatch');
        } finally {
          await repo.close();
          await store.dispose();
        }
      }

      // Case 3: deleted first chained row
      {
        const store = backend.create();
        const repo = await store.open();
        try {
          const r1 = await repo.appendAudit({ action: 'a.1', entityType: 't', entityId: '1' });
          const r2 = await repo.appendAudit({ action: 'a.2', entityType: 't', entityId: '2' });
          await dropOrDisableAuditTriggers(repo);
          await repo._raw(`DELETE FROM audit_log WHERE id = ${p(1)}`, [r1.id]);
          const report = await repo.verifyAuditChain();
          assert.equal(report.ok, false);
          assert.equal(report.total, 1);
          assert.equal(report.chained, 0);
          assert.equal(report.brokenAt.id, r2.id);
          assert.equal(report.brokenAt.reason, 'prev_hash_mismatch');
        } finally {
          await repo.close();
          await store.dispose();
        }
      }
    });

    describe('GET /api/audit/verify HTTP endpoint', () => {
      let store;
      let repo;
      let server;
      let base;
      let admin;
      let adminToken;

      before(async () => {
        store = backend.create();
        repo = await store.open();
        const config = loadConfig({ MFA_KEY: TEST_MFA_KEY });
        const authService = createAuthService({ repo, config });
        admin = await seedMfaAdmin(repo, { email: 'admin@example.com', displayName: 'Admin', password: 'admin-long-passphrase' });
        await seedUser(repo, { email: 'pilot@example.com', displayName: 'Pilot', role: 'pilot', password: 'pilot-long-passphrase' });
        await seedUser(repo, { email: 'viewer@example.com', displayName: 'Viewer', role: 'viewer', password: 'viewer-long-passphrase' });
        const tok = await authService.createApiToken({ userId: admin.id, name: 'Admin Bot', scopes: ['bot:read'], actorUserId: admin.id });
        adminToken = tok.token;
        server = createServer({ config, registry, repo, authService, logger: silentLogger });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
      });

      after(async () => {
        await new Promise((resolve) => server.close(resolve));
        await repo.close();
        await store.dispose();
      });

      it('requires a human admin session and reports tampered chains', async () => {
        const anon = createAuthClient(base);
        assert.equal((await anon.get('/api/audit/verify')).status, 401);

        const pilotClient = createAuthClient(base);
        await pilotClient.login('pilot@example.com', 'pilot-long-passphrase');
        assert.equal((await pilotClient.get('/api/audit/verify')).status, 403);

        const viewerClient = createAuthClient(base);
        await viewerClient.login('viewer@example.com', 'viewer-long-passphrase');
        assert.equal((await viewerClient.get('/api/audit/verify')).status, 403);

        assert.equal((await anon.get('/api/audit/verify', { bearer: adminToken })).status, 403);

        const adminClient = createAuthClient(base);
        await loginAdminWithMfa(adminClient, 'admin@example.com', 'admin-long-passphrase', admin.mfaSecret);
        const okRes = await adminClient.get('/api/audit/verify');
        assert.equal(okRes.status, 200);
        const okBody = await okRes.json();
        assert.equal(okBody.ok, true);
        assert.ok(okBody.total >= 4);
        assert.equal(okBody.chained, okBody.total);
        assert.match(okBody.headHash, /^[0-9a-f]{64}$/);

        // Tamper the first audit row and verify endpoint reports ok: false
        await dropOrDisableAuditTriggers(repo);
        const rows = await repo._raw('SELECT id FROM audit_log ORDER BY id ASC LIMIT 1');
        const targetId = Number(rows[0].id);
        await repo._raw(`UPDATE audit_log SET action = ${p(1)} WHERE id = ${p(2)}`, ['tampered.action', targetId]);

        const badRes = await adminClient.get('/api/audit/verify');
        assert.equal(badRes.status, 200);
        const badBody = await badRes.json();
        assert.equal(badBody.ok, false);
        assert.equal(badBody.brokenAt.id, targetId);
        assert.equal(badBody.brokenAt.reason, 'entry_hash_mismatch');
      });
    });
  });
}

describe('CLI scripts/verify-audit.mjs', () => {
  it('exits 0 on a valid chain and 1 on a tampered chain', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'r4f-verify-cli-'));
    const dbPath = path.join(dir, 'audit.sqlite');
    const env = { ...process.env, DATABASE_URL: '', DB_PATH: dbPath };
    try {
      const repo = await createRepository({ dbPath });
      await repo.migrate();
      await repo.appendAudit({ action: 'cli.one', entityType: 'test', entityId: '1', details: { a: 1 } });
      const second = await repo.appendAudit({ action: 'cli.two', entityType: 'test', entityId: '2', details: { b: 2 } });
      await repo.close();

      const okRun = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/verify-audit.mjs'], {
        env,
        encoding: 'utf8',
      });
      assert.equal(okRun.status, 0, okRun.stderr);
      const okJson = JSON.parse(okRun.stdout);
      assert.equal(okJson.ok, true);
      assert.equal(okJson.chained, 2);
      assert.equal(okJson.headId, second.id);

      const tamperRepo = await createRepository({ dbPath });
      await tamperRepo._raw('DROP TRIGGER audit_log_no_update');
      await tamperRepo._raw('UPDATE audit_log SET details = ? WHERE id = ?', ['{"b":99}', second.id]);
      await tamperRepo.close();

      const badRun = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/verify-audit.mjs'], {
        env,
        encoding: 'utf8',
      });
      assert.equal(badRun.status, 1, badRun.stderr);
      const badJson = JSON.parse(badRun.stdout);
      assert.equal(badJson.ok, false);
      assert.equal(badJson.brokenAt.id, second.id);
      assert.equal(badJson.brokenAt.reason, 'entry_hash_mismatch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
