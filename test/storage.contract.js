// Shared behavioural tests for every repository implementation.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { REPOSITORY_METHODS } from '../src/storage/repository.js';

/**
 * @param {string} name
 * @param {() => Promise<any>} open  returns a fresh, empty repository
 * @param {(repo: any) => Promise<void>} [dispose]
 */
export function repositoryContract(name, open, dispose = (repo) => repo.close()) {
  describe(`repository contract: ${name}`, () => {
    let repo;
    const p = (i) => (repo.dialect === 'postgres' ? `$${i}` : '?');

    before(async () => {
      repo = await open();
      await repo.migrate();
    });
    after(async () => {
      if (repo) await dispose(repo);
    });

    it('implements the full interface', () => {
      for (const m of REPOSITORY_METHODS) assert.equal(typeof repo[m], 'function', `missing ${m}`);
    });

    it('migrations are idempotent', async () => {
      assert.deepEqual(await repo.migrate(), []);
    });

    describe('users', () => {
      it('creates and looks up users case-insensitively', async () => {
        const u = await repo.createUser({ email: 'Alex.Testpilot@example.com', displayName: 'Alex Testpilot', role: 'pilot' });
        assert.equal(typeof u.id, 'number');
        assert.equal(u.active, true);
        assert.match(u.createdAt, /^\d{4}-\d{2}-\d{2}T/);
        assert.deepEqual(await repo.getUserByEmail('alex.testpilot@EXAMPLE.com'), u);
        assert.deepEqual(await repo.getUser(u.id), u);
        assert.equal(await repo.getUser(999999), null);
      });

      it('rejects duplicate emails regardless of case', async () => {
        await assert.rejects(
          repo.createUser({ email: 'ALEX.TESTPILOT@example.com', displayName: 'Dup' }),
          (err) => err.code === 'unique_violation',
        );
      });

      it('rejects unknown roles', async () => {
        await assert.rejects(repo.createUser({ email: 'x@example.com', displayName: 'X', role: 'captain' }), /Invalid role/);
      });
    });

    describe('forms and submissions', () => {
      it('upserts forms and stores submissions with JSON data', async () => {
        await repo.upsertForm({ id: 'tech-log-form1', title: 'Form 1', version: 1, templateSha256: 'a'.repeat(64) });
        const f = await repo.upsertForm({ id: 'tech-log-form1', title: 'Form 1 v2', version: 2, templateSha256: 'b'.repeat(64) });
        assert.deepEqual(f, { id: 'tech-log-form1', title: 'Form 1 v2', version: 2, templateSha256: 'b'.repeat(64) });

        const s = await repo.createSubmission({
          formId: 'tech-log-form1',
          formVersion: 2,
          templateSha256: 'b'.repeat(64),
          tail: 'N123AB',
          data: { leg1_origin: 'KTEB', nested: { ok: true } },
        });
        assert.equal(s.status, 'submitted');
        assert.deepEqual(s.data, { leg1_origin: 'KTEB', nested: { ok: true } });
        assert.deepEqual(await repo.getSubmission(s.id), s);

        const emailed = await repo.setSubmissionStatus(s.id, 'emailed');
        assert.equal(emailed.status, 'emailed');
        const list = await repo.listSubmissions({ formId: 'tech-log-form1', tail: 'N123AB' });
        assert.equal(list.length, 1);
        assert.equal(list[0].id, s.id);
        assert.deepEqual(await repo.listSubmissions({ tail: 'N999ZZ' }), []);
      });

      it('records the final PDF hash after the row is written', async () => {
        const s = await repo.createSubmission({ formId: 'tech-log-form1', formVersion: 2, templateSha256: 'b'.repeat(64), data: {} });
        assert.equal(s.pdfSha256, null);
        const updated = await repo.setSubmissionPdf(s.id, 'c'.repeat(64));
        assert.equal(updated.pdfSha256, 'c'.repeat(64));
        assert.equal((await repo.getSubmission(s.id)).pdfSha256, 'c'.repeat(64));
        await assert.rejects(repo.setSubmissionPdf(999999, 'd'.repeat(64)), (err) => err.code === 'not_found');
      });

      it('rejects submissions for unregistered forms', async () => {
        await assert.rejects(repo.createSubmission({ formId: 'nope', formVersion: 1, templateSha256: 'x', data: {} }));
      });
    });

    describe('serials', () => {
      it('requires a configured scope', async () => {
        await assert.rejects(repo.allocateSerial({ scope: 'N404NF' }), (err) => err.code === 'scope_not_found');
      });

      it('validates scope names and settings', async () => {
        await assert.rejects(repo.configureSerialScope({ scope: 'bad scope!' }), (err) => err.code === 'invalid_scope');
        await assert.rejects(repo.configureSerialScope({ scope: 'N1', padding: 20 }), (err) => err.code === 'invalid_padding');
        await assert.rejects(repo.configureSerialScope({ scope: 'N1', startNumber: -1 }), (err) => err.code === 'invalid_start');
      });

      it('allocates sequential numbers from the per-tail START with prefix and padding', async () => {
        const cfg = await repo.configureSerialScope({ scope: 'n123ab', prefix: 'N123AB-', padding: 5, startNumber: 1200 });
        assert.deepEqual(cfg, { scope: 'N123AB', prefix: 'N123AB-', padding: 5, startNumber: 1200, nextNumber: 1200 });
        const a = await repo.allocateSerial({ scope: 'N123AB' });
        const b = await repo.allocateSerial({ scope: 'n123ab' });
        assert.equal(a.number, 1200);
        assert.equal(a.formatted, 'N123AB-01200');
        assert.equal(b.number, 1201);
        assert.equal(b.formatted, 'N123AB-01201');
        assert.equal(a.status, 'issued');
      });

      it('keeps scopes independent, including global', async () => {
        await repo.configureSerialScope({ scope: 'global', prefix: 'TL', padding: 6 });
        await repo.configureSerialScope({ scope: 'N456CD', prefix: '', padding: 0, startNumber: 7 });
        assert.equal((await repo.allocateSerial({ scope: 'GLOBAL' })).formatted, 'TL000001');
        assert.equal((await repo.allocateSerial({ scope: 'N456CD' })).formatted, '7');
        assert.equal((await repo.allocateSerial({ scope: 'global' })).formatted, 'TL000002');
        assert.equal((await repo.allocateSerial({ scope: 'N123AB' })).number, 1202);
      });

      it('voiding keeps the number consumed', async () => {
        const voided = await repo.voidSerial({ scope: 'N123AB', number: 1202, reason: 'Spoiled page (test)' });
        assert.equal(voided.status, 'void');
        assert.equal(voided.voidReason, 'Spoiled page (test)');
        assert.ok(voided.voidedAt);
        const next = await repo.allocateSerial({ scope: 'N123AB' });
        assert.equal(next.number, 1203);
        const numbers = (await repo.listSerials({ scope: 'N123AB' })).map((s) => [s.number, s.status]);
        assert.deepEqual(numbers, [
          [1200, 'issued'],
          [1201, 'issued'],
          [1202, 'void'],
          [1203, 'issued'],
        ]);
      });

      it('rejects double voids, unknown serials and missing reasons', async () => {
        await assert.rejects(repo.voidSerial({ scope: 'N123AB', number: 1202, reason: 'again' }), (e) => e.code === 'already_void');
        await assert.rejects(repo.voidSerial({ scope: 'N123AB', number: 99999, reason: 'x' }), (e) => e.code === 'not_found');
        await assert.rejects(repo.voidSerial({ scope: 'N123AB', number: 1201, reason: '  ' }), (e) => e.code === 'reason_required');
      });

      it('reconfiguring never moves the counter backwards', async () => {
        const lowered = await repo.configureSerialScope({ scope: 'N123AB', prefix: 'AB-', padding: 4, startNumber: 1 });
        assert.equal(lowered.nextNumber, 1204);
        assert.equal(lowered.startNumber, 1);
        const n = await repo.allocateSerial({ scope: 'N123AB' });
        assert.equal(n.formatted, 'AB-1204');
        const raised = await repo.configureSerialScope({ scope: 'N123AB', prefix: 'AB-', padding: 4, startNumber: 5000 });
        assert.equal(raised.nextNumber, 5000);
        assert.equal((await repo.allocateSerial({ scope: 'N123AB' })).number, 5000);
        // Previously issued serials keep the format they were issued with.
        assert.equal((await repo.listSerials({ scope: 'N123AB' }))[0].formatted, 'N123AB-01200');
      });

      it('UNIQUE(scope, number) rejects a reused number at the database level', async () => {
        await assert.rejects(
          repo._raw(`INSERT INTO serials (scope, number, formatted) VALUES (${p(1)}, ${p(2)}, ${p(3)})`, ['N123AB', 1200, 'dup']),
          (err) => err.code === 'unique_violation',
        );
      });

      it('serial rows cannot be deleted, renumbered or reinstated', async () => {
        await assert.rejects(repo._raw(`DELETE FROM serials WHERE scope = ${p(1)}`, ['N123AB']), /permanent/);
        await assert.rejects(
          repo._raw(`UPDATE serials SET number = 1 WHERE scope = ${p(1)} AND number = ${p(2)}`, ['N123AB', 1201]),
          /immutable/,
        );
        await assert.rejects(
          repo._raw(`UPDATE serials SET status = 'issued', voided_at = NULL WHERE scope = ${p(1)} AND number = ${p(2)}`, ['N123AB', 1202]),
          /reinstated/,
        );
      });

      it('links a serial to a submission and issuer', async () => {
        const user = await repo.createUser({ email: 'sam.samplecopilot@example.com', displayName: 'Sam Samplecopilot' });
        const sub = await repo.createSubmission({ formId: 'tech-log-form1', formVersion: 2, templateSha256: 'b'.repeat(64), tail: 'N456CD', data: {} });
        const s = await repo.allocateSerial({ scope: 'N456CD', submissionId: sub.id, issuedBy: user.id });
        assert.equal(s.submissionId, sub.id);
        assert.equal(s.issuedBy, user.id);
      });

      it('concurrent allocations get distinct, gap-free numbers', async () => {
        await repo.configureSerialScope({ scope: 'N789EF', prefix: 'EF', padding: 3, startNumber: 1 });
        const results = await Promise.all(Array.from({ length: 25 }, () => repo.allocateSerial({ scope: 'N789EF' })));
        const numbers = results.map((r) => r.number).sort((a, b) => a - b);
        assert.deepEqual(numbers, Array.from({ length: 25 }, (_, i) => i + 1));
        assert.equal(new Set(results.map((r) => r.formatted)).size, 25);
      });

      it('ensureSerialScope creates a missing scope once and never changes an existing one', async () => {
        const created = await repo.ensureSerialScope({ scope: 'n602ab', prefix: '2AB ', padding: 6, startNumber: 1 });
        assert.deepEqual(created, { scope: 'N602AB', prefix: '2AB ', padding: 6, startNumber: 1, nextNumber: 1 });
        assert.equal((await repo.allocateSerial({ scope: 'N602AB' })).formatted, '2AB 000001');
        const again = await repo.ensureSerialScope({ scope: 'N602AB', prefix: 'X', padding: 2, startNumber: 900 });
        assert.deepEqual(again, { ...created, nextNumber: 2 });
        // A START configured ahead of the first issue wins over the form's defaults.
        await repo.configureSerialScope({ scope: 'N603AB', prefix: '3AB ', padding: 6, startNumber: 120 });
        assert.equal((await repo.ensureSerialScope({ scope: 'N603AB', startNumber: 1 })).nextNumber, 120);
        const audit = await repo.listAudit({ entityType: 'serial_scope', entityId: 'N602AB' });
        assert.deepEqual(audit.map((a) => a.action), ['serial_scope.create']);
      });

      it('concurrent first issues on a new scope create it once and stay gap-free', async () => {
        const results = await Promise.all(
          Array.from({ length: 10 }, async () => {
            await repo.ensureSerialScope({ scope: 'N604AB', prefix: '4AB ', padding: 6, startNumber: 1 });
            return repo.allocateSerial({ scope: 'N604AB' });
          }),
        );
        assert.deepEqual(results.map((r) => r.number).sort((a, b) => a - b), Array.from({ length: 10 }, (_, i) => i + 1));
        assert.equal((await repo.listAudit({ entityType: 'serial_scope', entityId: 'N604AB' })).length, 1);
      });
    });

    describe('audit log', () => {
      it('records serial issue/void/configure in the same transaction', async () => {
        const entries = await repo.listAudit({ entityType: 'serial', entityId: 'N123AB:1202' });
        assert.deepEqual(entries.map((e) => e.action), ['serial.issue', 'serial.void']);
        assert.equal(entries[1].details.reason, 'Spoiled page (test)');
        const cfg = await repo.listAudit({ entityType: 'serial_scope', entityId: 'N123AB' });
        assert.equal(cfg.length, 3);
      });

      it('appends and filters entries', async () => {
        const e = await repo.appendAudit({ action: 'submission.emailed', entityType: 'submission', entityId: 42, details: { to: ['ops@example.com'] } });
        assert.equal(e.entityId, '42');
        assert.deepEqual(e.details, { to: ['ops@example.com'] });
        const list = await repo.listAudit({ entityType: 'submission', entityId: 42 });
        assert.deepEqual(list, [e]);
      });

      it('is append-only', async () => {
        await assert.rejects(repo._raw("UPDATE audit_log SET action = 'tampered'"), /append-only/);
        await assert.rejects(repo._raw('DELETE FROM audit_log'), /append-only/);
      });

      it('requires action and entityType', async () => {
        await assert.rejects(repo.appendAudit({ entityType: 'x' }), (e) => e.code === 'invalid_audit');
      });
    });
  });
}
