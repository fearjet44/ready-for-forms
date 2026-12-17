// Shared behavioural tests for every repository implementation.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { REPOSITORY_METHODS } from '../src/storage/repository.js';
import { StorageError } from '../src/storage/serials.js';
import { computeStageFieldsHash, computeStageHash } from '../src/storage/stage-chain.js';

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
          signerName: 'Alex Testpilot',
          signedAt: '2026-12-04T18:00:00.000Z',
          signatureIntent: 'I intend to sign this log.',
          signatureSha256: 'd'.repeat(64),
        });
        assert.equal(s.status, 'submitted');
        assert.equal(s.hasPdf, false);
        assert.equal(s.serial, null);
        assert.equal(s.serialStatus, null);
        assert.equal(await repo.getSubmissionPdf(s.id), null);
        assert.equal(s.signerName, 'Alex Testpilot');
        assert.match(s.signedAt, /^2026-12-04T18:00:00/);
        assert.equal(s.signatureIntent, 'I intend to sign this log.');
        assert.equal(s.signatureSha256, 'd'.repeat(64));
        assert.deepEqual(s.data, { leg1_origin: 'KTEB', nested: { ok: true } });
        assert.deepEqual(await repo.getSubmission(s.id), s);

        const emailed = await repo.setSubmissionStatus(s.id, 'emailed');
        assert.equal(emailed.status, 'emailed');
        const list = await repo.listSubmissions({ formId: 'tech-log-form1', tail: 'n123ab' });
        assert.equal(list.length, 1);
        assert.equal(list[0].id, s.id);
        assert.deepEqual(await repo.listSubmissions({ tail: 'N999ZZ' }), []);
      });

      it('getLatestSignedSubmission ignores drafts/in_progress/void, matches tail case-insensitively, and falls back after void', async () => {
        assert.equal(await repo.getLatestSignedSubmission({ formId: 'tech-log-form1', tail: '' }), null);
        assert.equal(await repo.getLatestSignedSubmission({ formId: 'tech-log-form1', tail: 'N888LG' }), null);

        await repo.upsertForm({ id: 'tech-log-form1', title: 'Form 1', version: 2, templateSha256: 'b'.repeat(64) });
        const draft = await repo.createSubmission({
          formId: 'tech-log-form1',
          formVersion: 2,
          templateSha256: 'b'.repeat(64),
          tail: 'N888LG',
          status: 'draft',
          data: { airframe_hours_total: '9999.9' },
        });
        assert.equal(await repo.getLatestSignedSubmission({ formId: 'tech-log-form1', tail: 'n888lg' }), null);

        const p1 = await repo.createSubmission({
          formId: 'tech-log-form1',
          formVersion: 2,
          templateSha256: 'b'.repeat(64),
          tail: 'N888LG',
          status: 'submitted',
          data: { airframe_hours_total: '100.5' },
          signedAt: '2026-11-01T10:00:00.000Z',
        });
        const p2 = await repo.createSubmission({
          formId: 'tech-log-form1',
          formVersion: 2,
          templateSha256: 'b'.repeat(64),
          tail: 'N888LG',
          status: 'emailed',
          data: { airframe_hours_total: '102.3' },
          signedAt: '2026-11-02T10:00:00.000Z',
        });
        await repo.createSubmission({
          formId: 'tech-log-form1',
          formVersion: 2,
          templateSha256: 'b'.repeat(64),
          tail: 'N888LG',
          status: 'in_progress',
          data: { airframe_hours_total: '888.8' },
        });

        const latestBeforeVoid = await repo.getLatestSignedSubmission({ formId: 'tech-log-form1', tail: 'n888lg' });
        assert.equal(latestBeforeVoid.id, p2.id);
        assert.equal(latestBeforeVoid.data.airframe_hours_total, '102.3');

        await repo.voidSubmission({ id: p2.id, reason: 'Spoiled page' });
        const latestAfterVoid = await repo.getLatestSignedSubmission({ formId: 'tech-log-form1', tail: 'N888LG' });
        assert.equal(latestAfterVoid.id, p1.id);
        assert.equal(latestAfterVoid.data.airframe_hours_total, '100.5');
        assert.notEqual(latestAfterVoid.id, draft.id);
      });

      it('stores signedPdf optionally, records final hash/PDF once, and enforces submission immutability', async () => {
        const directBytes = Buffer.from('%PDF-1.7\n% direct\n');
        const direct = await repo.createSubmission({
          formId: 'tech-log-form1',
          formVersion: 2,
          templateSha256: 'b'.repeat(64),
          tail: 'N555XY',
          data: { leg1_origin: 'KJFK' },
          pdfSha256: 'a'.repeat(64),
          signedPdf: directBytes,
        });
        assert.equal(direct.hasPdf, true);
        assert.deepEqual(await repo.getSubmissionPdf(direct.id), directBytes);

        const s = await repo.createSubmission({ formId: 'tech-log-form1', formVersion: 2, templateSha256: 'b'.repeat(64), tail: 'N555XY', data: { leg1_origin: 'KLAX' } });
        assert.equal(s.pdfSha256, null);
        assert.equal(s.hasPdf, false);
        assert.equal(await repo.getSubmissionPdf(s.id), null);

        const pdfBytes = Buffer.from('%PDF-1.7\n% stamped\n');
        const updated = await repo.setSubmissionPdf(s.id, 'c'.repeat(64), pdfBytes);
        assert.equal(updated.pdfSha256, 'c'.repeat(64));
        assert.equal(updated.hasPdf, true);
        assert.deepEqual(await repo.getSubmissionPdf(s.id), pdfBytes);
        assert.equal((await repo.getSubmission(s.id)).hasPdf, true);
        await assert.rejects(repo.setSubmissionPdf(999999, 'd'.repeat(64)), (err) => err.code === 'not_found');

        // Recording PDF/hash a second time is forbidden by schema trigger
        await assert.rejects(
          repo.setSubmissionPdf(s.id, 'e'.repeat(64), Buffer.from('tamper')),
          (err) => err.code === 'integrity_violation' || /immutable/.test(err.message),
        );

        // Permanent and immutable triggers
        await assert.rejects(repo._raw(`DELETE FROM submissions WHERE id = ${p(1)}`, [s.id]), /permanent/);
        await assert.rejects(repo._raw(`UPDATE submissions SET tail = 'N999XX' WHERE id = ${p(1)}`, [s.id]), /immutable/);
        await assert.rejects(repo._raw(`UPDATE submissions SET data = '{}' WHERE id = ${p(1)}`, [s.id]), /immutable/);
        await assert.rejects(repo._raw(`UPDATE submissions SET signed_pdf = ${p(1)} WHERE id = ${p(2)}`, [Buffer.from('x'), s.id]), /immutable/);

        // Monotonic status transitions
        await assert.rejects(repo.setSubmissionStatus(s.id, 'draft'), /revert/);
        const emailed = await repo.setSubmissionStatus(s.id, 'emailed');
        assert.equal(emailed.status, 'emailed');
        await assert.rejects(repo.setSubmissionStatus(s.id, 'submitted'), /immutable/);
        const voided = await repo.setSubmissionStatus(s.id, 'void');
        assert.equal(voided.status, 'void');
        await assert.rejects(repo.setSubmissionStatus(s.id, 'submitted'), /reinstated/);

        // Extended filters: status, serial, from/to, limit/offset
        await repo.configureSerialScope({ scope: 'N555XY', prefix: '5XY ', padding: 4, startNumber: 1 });
        const issued = await repo.allocateSerial({ scope: 'N555XY', submissionId: direct.id });
        const bySerial = await repo.listSubmissions({ serial: '5XY 0001' });
        assert.deepEqual(bySerial.map((x) => x.id), [direct.id]);
        assert.equal(bySerial[0].serial, issued.formatted);
        assert.equal(bySerial[0].serialStatus, 'issued');

        const voidList = await repo.listSubmissions({ tail: 'n555xy', status: 'void' });
        assert.deepEqual(voidList.map((x) => x.id), [s.id]);
        const rangeList = await repo.listSubmissions({ tail: 'N555XY', from: '2020-01-01T00:00:00.000Z', to: '2099-01-01T00:00:00.000Z', limit: 1, offset: 0 });
        assert.equal(rangeList.length, 1);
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

      it('listSerialScopes returns global first then sorted scopes with issued and void counts', async () => {
        const all = await repo.listSerialScopes();
        assert.equal(all[0].scope, 'global');
        const tails = all.slice(1).map((s) => s.scope);
        assert.deepEqual([...tails].sort((a, b) => a.localeCompare(b)), tails);
        const n123 = all.find((s) => s.scope === 'N123AB');
        assert.equal(n123.issuedCount, 5);
        assert.equal(n123.voidCount, 1);
        assert.equal(n123.nextFormatted, 'AB-5001');
        assert.equal(n123.isDocumentScope, false);
        assert.ok(n123.updatedAt);
      });

      it('voidSerial voids linked submissions, records audit entries, validates inputs, and never reuses the number', async () => {
        const voider = await repo.createUser({ email: 'void-actor@example.com', displayName: 'Void Actor', role: 'admin' });
        await repo.configureSerialScope({ scope: 'N888VH', prefix: '8VH ', padding: 4, startNumber: 10 });
        const sub = await repo.createSubmission({
          formId: 'tech-log-form1',
          formVersion: 2,
          templateSha256: 'b'.repeat(64),
          tail: 'N888VH',
          status: 'emailed',
          data: {},
        });
        const issued = await repo.allocateSerial({ scope: 'N888VH', submissionId: sub.id, issuedBy: voider.id });

        await assert.rejects(repo.voidSerial({ scope: 'N888VH', number: -1, reason: 'bad' }), (e) => e.code === 'invalid_number');
        await assert.rejects(repo.voidSerial({ scope: 'N888VH', number: 10, reason: 'x'.repeat(501) }), (e) => e.code === 'reason_too_long');

        const voided = await repo.voidSerial({
          scope: 'N888VH',
          number: issued.number,
          reason: '  Entered wrong leg times  ',
          voidedBy: voider.id,
        });
        assert.equal(voided.status, 'void');
        assert.equal(voided.voidReason, 'Entered wrong leg times');
        assert.equal(voided.voidedBy, voider.id);

        const refreshedSub = await repo.getSubmission(sub.id);
        assert.equal(refreshedSub.status, 'void');
        assert.equal(refreshedSub.serial, '8VH 0010');
        assert.equal(refreshedSub.serialStatus, 'void');
        assert.equal(refreshedSub.serialScope, 'N888VH');
        assert.equal(refreshedSub.serialNumber, 10);
        assert.equal(refreshedSub.serialVoidReason, 'Entered wrong leg times');
        assert.equal(refreshedSub.serialVoidedAt, voided.voidedAt);

        const serialAudit = await repo.listAudit({ entityType: 'serial', entityId: 'N888VH:10' });
        assert.deepEqual(serialAudit.map((a) => a.action), ['serial.issue', 'serial.void']);
        assert.equal(serialAudit[1].details.submissionId, sub.id);

        const subAudit = await repo.listAudit({ entityType: 'submission', entityId: sub.id });
        assert.deepEqual(subAudit.map((a) => a.action), ['submission.void']);
        assert.equal(subAudit[0].details.reason, 'Entered wrong leg times');

        const next = await repo.allocateSerial({ scope: 'N888VH', issuedBy: voider.id });
        assert.equal(next.number, 11);
      });

      it('listSerialLedger filters by scope, status, and search query with joined metadata', async () => {
        const allForTail = await repo.listSerialLedger({ scope: 'n888vh' });
        assert.equal(allForTail.length, 2);
        assert.deepEqual(allForTail.map((s) => s.number), [11, 10]);
        assert.equal(allForTail[0].issuedByName, 'Void Actor');
        assert.equal(allForTail[1].status, 'void');
        assert.equal(allForTail[1].voidedByName, 'Void Actor');
        assert.equal(allForTail[1].submissionFormId, 'tech-log-form1');
        assert.equal(allForTail[1].submissionTail, 'N888VH');
        assert.equal(allForTail[1].submissionStatus, 'void');

        const voidOnly = await repo.listSerialLedger({ scope: 'N888VH', status: 'void' });
        assert.deepEqual(voidOnly.map((s) => s.formatted), ['8VH 0010']);

        const byQuery = await repo.listSerialLedger({ query: '8VH 0011' });
        assert.deepEqual(byQuery.map((s) => s.formatted), ['8VH 0011']);

        await assert.rejects(repo.listSerialLedger({ status: 'bogus' }), (e) => e.code === 'invalid_status');
      });
    });

    describe('batch signing', () => {
      const pdfBytes = (tag) => Buffer.from(`%PDF-1.7\n% fake bytes ${tag}\n`);
      const DA = { scope: 'DA', prefix: 'DA-', padding: 4, startNumber: 1 };
      const at = (ms) => new Date(Date.UTC(2026, 10, 26, 15, 0, 0) + ms).toISOString();
      const claim = (documentId, ms = 0, staleMs = 120_000) =>
        repo.claimDocumentSerial({ documentId, ...DA, claimedAt: at(ms), staleBefore: at(ms - staleMs) });
      const complete = (doc, serial, tag = 'signed') =>
        repo.completeDocumentSigning({
          documentId: doc.id,
          serialId: serial.id,
          signedPdf: pdfBytes(tag),
          signedSha256: 'e'.repeat(64),
          signedAt: at(1000),
          signerName: 'A. Testpilot',
          signatureSha256: 'f'.repeat(64),
          signatureIntent: 'I intend to sign.',
          placement: { page: 0, anchor: 'end', x: 0.1, y: 0.8, w: 0.3, h: 0.06 },
        });
      let batch;
      let docs;

      it('stores signer profiles with an optional saved signature', async () => {
        const p = await repo.createSignerProfile({ name: '  A. Testpilot ' });
        assert.equal(p.name, 'A. Testpilot');
        assert.equal(p.hasSignature, false);
        assert.equal(await repo.getSignerSignature(p.id), null);
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
        const saved = await repo.setSignerSignature(p.id, png);
        assert.equal(saved.hasSignature, true);
        assert.match(saved.signatureSha256, /^[0-9a-f]{64}$/);
        assert.deepEqual(await repo.getSignerSignature(p.id), png);
        assert.equal((await repo.listSignerProfiles())[0].id, p.id);
        await assert.rejects(repo.createSignerProfile({ name: '   ' }));
      });

      it('creates a batch and stores uploaded PDFs in the database, in order', async () => {
        batch = await repo.createBatch({ serialScope: 'da', timezone: 'America/New_York' });
        assert.equal(batch.serialScope, 'DA');
        assert.deepEqual(batch.counts, { total: 0, signed: 0, skipped: 0, signing: 0, pending: 0 });
        docs = [];
        for (let i = 1; i <= 3; i++) {
          docs.push(
            await repo.addBatchDocument({ batchId: batch.id, filename: `Letter ${i}.pdf`, pdf: pdfBytes(i), sha256: String(i).repeat(64), pageCount: 1, maxDocuments: 3, maxTotalBytes: 1000 }),
          );
        }
        assert.deepEqual(docs.map((d) => [d.position, d.status, d.serial]), [[1, 'pending', null], [2, 'pending', null], [3, 'pending', null]]);
        assert.deepEqual(await repo.getBatchDocumentPdf(docs[1].id, 'original'), pdfBytes(2));
        assert.equal(await repo.getBatchDocumentPdf(docs[1].id, 'signed'), null);
        assert.equal((await repo.getBatch(batch.id)).counts.total, 3);
        const audit = await repo.listAudit({ entityType: 'batch_document', entityId: docs[0].id });
        assert.deepEqual(audit.map((a) => a.action), ['batch.document.upload']);
        assert.doesNotMatch(JSON.stringify(audit), /Letter/);
      });

      it('enforces the document count and total size limits', async () => {
        await assert.rejects(
          repo.addBatchDocument({ batchId: batch.id, filename: 'x.pdf', pdf: pdfBytes(4), sha256: '4'.repeat(64), pageCount: 1, maxDocuments: 3, maxTotalBytes: 1000 }),
          (e) => e.code === 'batch_full',
        );
        const other = await repo.createBatch({ serialScope: 'DA' });
        await assert.rejects(
          repo.addBatchDocument({ batchId: other.id, filename: 'x.pdf', pdf: Buffer.alloc(200, 1), sha256: '5'.repeat(64), pageCount: 1, maxDocuments: 3, maxTotalBytes: 100 }),
          (e) => e.code === 'batch_too_large',
        );
        await assert.rejects(
          repo.addBatchDocument({ batchId: 999999, filename: 'x.pdf', pdf: pdfBytes(6), sha256: '6'.repeat(64), pageCount: 1 }),
          (e) => e.code === 'not_found',
        );
      });

      it('placement and skip never issue a serial', async () => {
        await repo.setBatchPlacement(batch.id, { page: 0, anchor: 'end', x: 0.1, y: 0.8, w: 0.3, h: 0.06 });
        const moved = await repo.setDocumentPlacement(docs[1].id, { page: 0, anchor: 'start', x: 0.5, y: 0.5, w: 0.2, h: 0.05 });
        assert.equal(moved.placement.x, 0.5);
        assert.equal((await repo.skipBatchDocument(docs[2].id)).status, 'skipped');
        assert.equal((await repo.skipBatchDocument(docs[2].id)).status, 'skipped');
        assert.equal(await repo.getSerialScope('DA'), null);
        assert.deepEqual((await repo.listAudit({ entityType: 'batch_document', entityId: docs[2].id })).map((a) => a.action), ['batch.document.upload', 'batch.document.skip']);
      });

      it('claims issue one DA serial per document; repeats see busy, then signed', async () => {
        const first = await claim(docs[0].id);
        assert.equal(first.state, 'claimed');
        assert.deepEqual([first.serial.scope, first.serial.formatted, first.serial.batchDocumentId], ['DA', 'DA-0001', docs[0].id]);
        assert.equal(first.document.status, 'signing');
        assert.equal((await claim(docs[0].id, 10)).state, 'busy');
        const signed = await complete(docs[0], first.serial);
        assert.deepEqual([signed.status, signed.serial, signed.signerName, signed.signatureIntent], ['signed', 'DA-0001', 'A. Testpilot', 'I intend to sign.']);
        assert.deepEqual(await repo.getBatchDocumentPdf(docs[0].id, 'signed'), pdfBytes('signed'));
        assert.equal((await claim(docs[0].id, 20)).state, 'signed');
        assert.deepEqual((await repo.listSerials({ scope: 'DA' })).map((s) => s.formatted), ['DA-0001']);
        // The DA counter is its own scope: tails are untouched.
        assert.equal((await repo.getSerialScope('N123AB')).nextNumber, 5001);
      });

      it('a skipped document can still be signed later', async () => {
        const c = await claim(docs[2].id);
        assert.equal(c.serial.formatted, 'DA-0002');
        assert.equal((await complete(docs[2], c.serial)).status, 'signed');
      });

      it('abandoning voids the serial (never reused) and the retry gets the next number', async () => {
        const c = await claim(docs[1].id);
        assert.equal(c.serial.formatted, 'DA-0003');
        const back = await repo.abandonDocumentSigning({ documentId: docs[1].id, serialId: c.serial.id, reason: 'PDF stamp failed after issue' });
        assert.deepEqual([back.status, back.serial, back.lastError], ['pending', null, 'PDF stamp failed after issue']);
        const [voided] = (await repo.listSerials({ scope: 'DA' })).filter((s) => s.number === 3);
        assert.deepEqual([voided.status, voided.voidReason, voided.batchDocumentId], ['void', 'PDF stamp failed after issue', docs[1].id]);
        const retry = await claim(docs[1].id);
        assert.equal(retry.serial.formatted, 'DA-0004');
        await complete(docs[1], retry.serial);
        assert.deepEqual((await repo.getBatch(batch.id)).counts, { total: 3, signed: 3, skipped: 0, signing: 0, pending: 0 });
      });

      it('recovers a stale claim by voiding its serial; the old request can no longer complete', async () => {
        const b2 = await repo.createBatch({ serialScope: 'DA' });
        const d = await repo.addBatchDocument({ batchId: b2.id, filename: 'Stale.pdf', pdf: pdfBytes('s'), sha256: '7'.repeat(64), pageCount: 1 });
        const old = await claim(d.id, 0);
        const fresh = await claim(d.id, 200_000);
        assert.equal(fresh.state, 'claimed');
        assert.equal(fresh.serial.number, old.serial.number + 1);
        const stale = (await repo.listSerials({ scope: 'DA' })).find((s) => s.id === old.serial.id);
        assert.equal(stale.status, 'void');
        assert.match(stale.voidReason, /interrupted/);
        await assert.rejects(complete(d, old.serial), (e) => e.code === 'claim_lost');
        assert.equal((await complete(d, fresh.serial)).serial, fresh.serial.formatted);
      });

      it('the schema allows at most one issued serial per document', async () => {
        await assert.rejects(
          repo._raw(`INSERT INTO serials (scope, number, formatted, batch_document_id) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)})`, ['DA', 9000, 'DA-9000', docs[0].id]),
          (err) => err.code === 'unique_violation',
        );
        await assert.rejects(repo._raw(`UPDATE serials SET batch_document_id = NULL WHERE scope = ${p(1)}`, ['DA']), /immutable/);
      });

      it('signed documents and originals are immutable and permanent', async () => {
        await assert.rejects(repo._raw(`UPDATE batch_documents SET status = 'pending' WHERE id = ${p(1)}`, [docs[0].id]), /immutable/);
        await assert.rejects(repo.setDocumentPlacement(docs[0].id, null), (e) => e.code === 'already_signed');
        await assert.rejects(repo.skipBatchDocument(docs[0].id), (e) => e.code === 'already_signed');
        const b3 = await repo.createBatch({ serialScope: 'DA' });
        const d = await repo.addBatchDocument({ batchId: b3.id, filename: 'Orig.pdf', pdf: pdfBytes('o'), sha256: '8'.repeat(64), pageCount: 1 });
        await assert.rejects(repo._raw(`UPDATE batch_documents SET original_sha256 = 'x' WHERE id = ${p(1)}`, [d.id]), /immutable/);
        await assert.rejects(repo._raw(`DELETE FROM batch_documents WHERE id = ${p(1)}`, [d.id]), /permanent/);
      });

      it('finds signed batch documents by signed_sha256 and ignores unsigned/invalid hashes', async () => {
        const hits = await repo.findBatchDocumentsBySignedSha256('e'.repeat(64));
        assert.ok(hits.length >= 1);
        assert.equal(hits[0].signedSha256, 'e'.repeat(64));
        assert.ok('batchName' in hits[0]);
        assert.ok('serial' in hits[0]);
        assert.deepEqual(await repo.findBatchDocumentsBySignedSha256('0'.repeat(64)), []);
        assert.deepEqual(await repo.findBatchDocumentsBySignedSha256('not-a-sha256'), []);
      });

      it('concurrent claims on one document issue exactly one serial', async () => {
        const b4 = await repo.createBatch({ serialScope: 'DA' });
        const d = await repo.addBatchDocument({ batchId: b4.id, filename: 'Race.pdf', pdf: pdfBytes('r'), sha256: '9'.repeat(64), pageCount: 1 });
        const results = await Promise.all(Array.from({ length: 8 }, () => claim(d.id)));
        assert.equal(results.filter((r) => r.state === 'claimed').length, 1);
        assert.equal(results.filter((r) => r.state === 'busy').length, 7);
        assert.equal((await repo.listSerials({ scope: 'DA' })).filter((s) => s.batchDocumentId === d.id).length, 1);
      });

      it('stores the batch signer and signature', async () => {
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]);
        const b = await repo.setBatchSigner(batch.id, { signerName: 'A. Testpilot', signaturePng: png });
        assert.equal(b.signerName, 'A. Testpilot');
        assert.equal(b.hasSignature, true);
        assert.deepEqual(await repo.getBatchSignature(batch.id), png);
        assert.deepEqual((await repo.listAudit({ entityType: 'batch', entityId: batch.id })).map((a) => a.action), ['batch.create', 'batch.placement', 'batch.signature']);
      });

      it('voidSerial rejects actively signing batch documents and allows voiding signed ones', async () => {
        const b5 = await repo.createBatch({ serialScope: 'DA' });
        const dSigning = await repo.addBatchDocument({ batchId: b5.id, filename: 'Active.pdf', pdf: pdfBytes('act'), sha256: '4'.repeat(64), pageCount: 1 });
        const dSigned = await repo.addBatchDocument({ batchId: b5.id, filename: 'Done.pdf', pdf: pdfBytes('done'), sha256: '5'.repeat(64), pageCount: 1 });

        const signingClaim = await claim(dSigning.id);
        assert.equal(signingClaim.state, 'claimed');
        await assert.rejects(
          repo.voidSerial({ scope: 'DA', number: signingClaim.serial.number, reason: 'In flight' }),
          (e) => e.code === 'document_signing' && e.status === 409,
        );

        const signedClaim = await claim(dSigned.id);
        assert.equal(signedClaim.state, 'claimed');
        await complete(dSigned, signedClaim.serial, 'done-signed');

        const voided = await repo.voidSerial({ scope: 'DA', number: signedClaim.serial.number, reason: 'Superseded letter' });
        assert.equal(voided.status, 'void');

        const docAudit = await repo.listAudit({ entityType: 'batch_document', entityId: dSigned.id });
        assert.ok(docAudit.some((a) => a.action === 'batch.document.serial_void' && a.details.reason === 'Superseded letter'));

        const [ledgerRow] = await repo.listSerialLedger({ scope: 'DA', query: signedClaim.serial.formatted });
        assert.equal(ledgerRow.batchId, b5.id);
        assert.equal(ledgerRow.batchDocumentFilename, 'Done.pdf');
        assert.equal(ledgerRow.batchDocumentStatus, 'signed');
        assert.equal(ledgerRow.voidReason, 'Superseded letter');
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
        assert.match(e.entryHash, /^[0-9a-f]{64}$/);
        const list = await repo.listAudit({ entityType: 'submission', entityId: 42 });
        assert.deepEqual(list, [e]);
      });

      it('hash-chains every entry and stays valid under concurrent writes', async () => {
        const e1 = await repo.appendAudit({ action: 'chain.one', entityType: 'test', entityId: '1', details: { b: 2, a: 1 } });
        const e2 = await repo.appendAudit({ action: 'chain.two', entityType: 'test', entityId: '2', details: { ok: true } });
        assert.equal(e2.prevHash, e1.entryHash);
        assert.match(e2.entryHash, /^[0-9a-f]{64}$/);

        await repo.configureSerialScope({ scope: 'N901AC', prefix: 'AC-', padding: 4, startNumber: 1 });
        await Promise.all(
          Array.from({ length: 20 }, (_, i) =>
            i % 2 === 0
              ? repo.appendAudit({ action: 'chain.concurrent', entityType: 'test', entityId: i, details: { i } })
              : repo.allocateSerial({ scope: 'N901AC' }),
          ),
        );

        const report = await repo.verifyAuditChain();
        assert.equal(report.ok, true);
        assert.equal(report.brokenAt, null);
        assert.equal(report.legacy, 0);
        assert.equal(report.chained, report.total);
        assert.equal(report.checked, report.total);
        assert.ok(report.total >= 22);
        const all = await repo._raw('SELECT id, entry_hash FROM audit_log ORDER BY id DESC LIMIT 1');
        assert.equal(report.headId, Number(all[0].id));
        assert.equal(report.headHash, all[0].entry_hash);
      });

      it('is append-only', async () => {
        await assert.rejects(repo._raw("UPDATE audit_log SET action = 'tampered'"), /append-only/);
        await assert.rejects(repo._raw('DELETE FROM audit_log'), /append-only/);
      });

      it('requires action and entityType', async () => {
        await assert.rejects(repo.appendAudit({ entityType: 'x' }), (e) => e.code === 'invalid_audit');
      });
    });

    describe('auth sessions and api tokens', () => {
      it('counts users, loads auth hashes only via getUserAuth*, and updates users', async () => {
        const before = await repo.countUsers();
        const u = await repo.createUser({
          email: 'captain@example.com',
          displayName: 'Captain Test',
          role: 'pilot',
          passwordHash: 'scrypt$16384$8$1$aa$bb',
          pinHash: 'scrypt$16384$8$1$cc$dd',
        });
        assert.equal(await repo.countUsers(), before + 1);
        assert.equal(u.hasPassword, true);
        assert.equal(u.hasPin, true);
        assert.equal('passwordHash' in u, false);
        assert.equal('pinHash' in u, false);

        const authById = await repo.getUserAuth(u.id);
        const authByEmail = await repo.getUserAuthByEmail('CAPTAIN@EXAMPLE.COM');
        assert.equal(authById.passwordHash, 'scrypt$16384$8$1$aa$bb');
        assert.equal(authByEmail.pinHash, 'scrypt$16384$8$1$cc$dd');

        const updated = await repo.updateUser(u.id, { role: 'admin', active: false, lastLoginAt: '2026-12-04T00:00:00.000Z' });
        assert.equal(updated.role, 'admin');
        assert.equal(updated.active, false);
        assert.match(updated.lastLoginAt, /^2026-12-04T00:00:00/);
      });

      it('manages session lifecycle including expiry and user deletion cascade', async () => {
        const u = await repo.createUser({ email: 'sess@example.com', displayName: 'Session User', role: 'pilot', passwordHash: 'h' });
        const s1 = await repo.createSession({
          tokenSha256: 's'.repeat(64),
          userId: u.id,
          expiresAt: '2099-01-01T00:00:00.000Z',
          userAgent: 'TestAgent',
          ipAddress: '127.0.0.1',
        });
        assert.equal(s1.userId, u.id);
        assert.equal('tokenSha256' in s1, false);
        const found = await repo.getSessionByTokenHash('s'.repeat(64));
        assert.equal(found.user.email, 'sess@example.com');
        assert.equal(found.session.id, s1.id);

        await repo.touchSession(s1.id, '2026-12-04T12:00:00.000Z');
        assert.match((await repo.getSessionByTokenHash('s'.repeat(64))).session.lastSeenAt, /^2026-12-04T12:00:00/);

        const verified = await repo.setSessionBatchPinVerified(s1.id, '2026-12-04T12:05:00.000Z');
        assert.match(verified.batchPinVerifiedAt, /^2026-12-04T12:05:00/);
        assert.match((await repo.getSessionByTokenHash('s'.repeat(64))).session.batchPinVerifiedAt, /^2026-12-04T12:05:00/);
        await repo.clearUserBatchPinSessions(u.id);
        assert.equal((await repo.getSessionByTokenHash('s'.repeat(64))).session.batchPinVerifiedAt, null);

        await repo.createSession({ tokenSha256: 'e'.repeat(64), userId: u.id, expiresAt: '2020-01-01T00:00:00.000Z' });
        await repo.deleteExpiredSessions('2025-01-01T00:00:00.000Z');
        assert.equal(await repo.getSessionByTokenHash('e'.repeat(64)), null);
        assert.ok(await repo.getSessionByTokenHash('s'.repeat(64)));

        await repo.deleteSessionByTokenHash('s'.repeat(64));
        assert.equal(await repo.getSessionByTokenHash('s'.repeat(64)), null);

        await repo.createSession({ tokenSha256: 'u'.repeat(64), userId: u.id, expiresAt: '2099-01-01T00:00:00.000Z' });
        await repo.deleteUserSessions(u.id);
        assert.equal(await repo.getSessionByTokenHash('u'.repeat(64)), null);
      });

      it('claims initial admin, manages MFA enrollment, recovery codes, and operator recovery', async () => {
        // Fresh repository to exercise zero-user atomic claim
        const fresh = await open();
        await fresh.migrate();
        try {
          const claimed = await fresh.claimInitialAdmin({
            email: 'first@example.com',
            displayName: 'First Admin',
            passwordHash: 'scrypt$16384$8$1$aa$bb',
          });
          assert.equal(claimed.role, 'admin');
          assert.equal(claimed.mfaEnabled, false);
          await assert.rejects(
            () =>
              fresh.claimInitialAdmin({
                email: 'second@example.com',
                displayName: 'Second',
                passwordHash: 'scrypt$16384$8$1$cc$dd',
              }),
            (e) => e instanceof StorageError && e.code === 'already_claimed' && e.status === 409,
          );

          const s0 = await fresh.createSession({
            tokenSha256: 'a'.repeat(64),
            userId: claimed.id,
            expiresAt: '2099-01-01T00:00:00.000Z',
          });
          assert.equal(s0.mfaVerified, false);

          await fresh.setSessionMfaPending(s0.id, { encryptedSecret: 'v1:iv:tag:ct', expiresAt: '2099-01-01T00:10:00.000Z' });
          const pending = await fresh.getSessionMfaPending(s0.id);
          assert.equal(pending.mfaPending, 'v1:iv:tag:ct');

          const enrolled = await fresh.completeMfaEnrollment({
            userId: claimed.id,
            sessionId: s0.id,
            encryptedSecret: 'v1:iv:tag:ct2',
            counter: 100,
            recoveryCodeHashes: ['h1', 'h2'],
            newTokenSha256: 'b'.repeat(64),
            newExpiresAt: '2099-01-01T01:00:00.000Z',
          });
          assert.equal(enrolled.user.mfaEnabled, true);
          assert.equal(enrolled.session.mfaVerified, true);
          assert.equal(await fresh.getSessionByTokenHash('a'.repeat(64)), null);
          assert.equal(await fresh.countRemainingRecoveryCodes(claimed.id), 2);

          // TOTP replay rejected at <= 100
          await assert.rejects(
            () =>
              fresh.rotateSessionMfaVerified({
                sessionId: enrolled.session.id,
                userId: claimed.id,
                newTokenSha256: 'c'.repeat(64),
                newExpiresAt: '2099-01-01T02:00:00.000Z',
                counter: 100,
              }),
            (e) => e instanceof StorageError && e.code === 'totp_replay' && e.status === 401,
          );

          // Recovery code works once and rejects reuse
          const recUsed = await fresh.rotateSessionMfaVerified({
            sessionId: enrolled.session.id,
            userId: claimed.id,
            newTokenSha256: 'd'.repeat(64),
            newExpiresAt: '2099-01-01T02:00:00.000Z',
            recoveryCodeHash: 'h1',
          });
          assert.equal(recUsed.remainingRecoveryCodes, 1);
          assert.equal(await fresh.countRemainingRecoveryCodes(claimed.id), 1);
          await assert.rejects(
            () =>
              fresh.rotateSessionMfaVerified({
                sessionId: recUsed.session.id,
                userId: claimed.id,
                newTokenSha256: 'e'.repeat(64),
                newExpiresAt: '2099-01-01T02:00:00.000Z',
                recoveryCodeHash: 'h1',
              }),
            (e) => e instanceof StorageError && e.code === 'invalid_recovery_code' && e.status === 401,
          );

          // API token + operatorResetMfa revokes sessions, tokens, MFA, and demotes admin
          await fresh.createApiToken({
            userId: claimed.id,
            name: 'Admin Tok',
            tokenPrefix: 'r4f_12345678',
            tokenSha256: 'f'.repeat(64),
            scopes: ['forms:read'],
          });
          const afterReset = await fresh.operatorResetMfa({ userId: claimed.id, reason: 'Lost hardware token on trip' });
          assert.equal(afterReset.role, 'pilot');
          assert.equal(afterReset.mfaEnabled, false);
          assert.equal(await fresh.countRemainingRecoveryCodes(claimed.id), 0);
          assert.equal(await fresh.getSessionByTokenHash('d'.repeat(64)), null);
          const toks = await fresh.listApiTokens({ userId: claimed.id });
          assert.ok(toks[0].revokedAt);

          const promoted = await fresh.operatorPromoteAdmin({ userId: claimed.id, reason: 'Promoted after MFA recovery' });
          assert.equal(promoted.role, 'admin');
          const demoted = await fresh.operatorDemoteAdmin({ userId: claimed.id, reason: 'Stepping down from admin duty' });
          assert.equal(demoted.role, 'pilot');
        } finally {
          await dispose(fresh);
        }
      });

      it('manages api token creation, lookup, touch, listing, and revocation without exposing hashes', async () => {
        const u = await repo.createUser({ email: 'botuser@example.com', displayName: 'Bot Owner', role: 'pilot' });
        const t = await repo.createApiToken({
          userId: u.id,
          name: 'Pilot Records',
          tokenPrefix: 'r4f_abcdef12',
          tokenSha256: 't'.repeat(64),
          scopes: ['bot:read', 'batch:read'],
          createdBy: u.id,
        });
        assert.equal('tokenSha256' in t, false);
        assert.deepEqual(t.scopes, ['bot:read', 'batch:read']);
        assert.equal(t.revokedAt, null);

        const hit = await repo.getApiTokenByHash('t'.repeat(64));
        assert.equal(hit.user.id, u.id);
        assert.equal(hit.token.name, 'Pilot Records');

        await repo.touchApiToken(t.id, '2026-12-04T15:00:00.000Z');
        const list = await repo.listApiTokens({ userId: u.id });
        assert.equal(list.length, 1);
        assert.match(list[0].lastUsedAt, /^2026-12-04T15:00:00/);
        assert.equal('tokenSha256' in list[0], false);

        const revoked = await repo.revokeApiToken(t.id, '2026-12-04T16:00:00.000Z');
        assert.match(revoked.revokedAt, /^2026-12-04T16:00:00/);
      });

      it('stores and updates runtime app settings with updater metadata', async () => {
        const setter = await repo.createUser({ email: 'settings-admin@example.com', displayName: 'Settings Admin', role: 'admin' });
        assert.equal(await repo.getAppSetting('auth.self_registration'), null);

        const created = await repo.setAppSetting(
          'auth.self_registration',
          { enabled: true, defaultRole: 'viewer' },
          { updatedBy: setter.id },
        );
        assert.equal(created.key, 'auth.self_registration');
        assert.deepEqual(created.value, { enabled: true, defaultRole: 'viewer' });
        assert.equal(created.updatedBy, setter.id);
        assert.match(created.updatedAt, /^\d{4}-\d{2}-\d{2}T/);

        const updated = await repo.setAppSetting(
          'auth.self_registration',
          { enabled: false, defaultRole: 'pilot' },
          { updatedBy: setter.id },
        );
        assert.deepEqual(updated.value, { enabled: false, defaultRole: 'pilot' });
        assert.deepEqual((await repo.getAppSetting('auth.self_registration')).value, { enabled: false, defaultRole: 'pilot' });

        await assert.rejects(repo.setAppSetting('', { a: 1 }), (e) => e.code === 'invalid_setting');
        await assert.rejects(repo.setAppSetting('x', ['not-an-object']), (e) => e.code === 'invalid_setting');
      });
    });

    describe('multi-stage submissions & stage signatures', () => {
      it('supports drafts, in-progress stage signing, append-only signatures, voiding, and stage chain verification', async () => {
        const signer1 = await repo.createUser({ email: 'stage1@example.com', displayName: 'Stage One', role: 'mechanic' });
        const signer2 = await repo.createUser({ email: 'stage2@example.com', displayName: 'Stage Two', role: 'admin' });
        await repo.upsertForm({ id: 'staged-contract', title: 'Staged Contract', version: 1, templateSha256: 'c'.repeat(64) });

        const draft = await repo.createSubmission({
          formId: 'staged-contract',
          formVersion: 1,
          templateSha256: 'c'.repeat(64),
          userId: signer1.id,
          tail: 'N700AB',
          status: 'draft',
          data: { tail: 'N700AB' },
          stageCount: 2,
          currentStageIndex: 0,
          currentStageId: 'inspect',
        });
        assert.equal(draft.status, 'draft');
        assert.equal(draft.stageCount, 2);
        assert.equal(draft.currentStageIndex, 0);
        assert.equal(draft.currentStageId, 'inspect');
        assert.deepEqual(await repo.getSubmission(draft.id), draft);

        const updatedDraft = await repo.updateSubmissionDraft({
          id: draft.id,
          tail: 'N701AB',
          data: { tail: 'N701AB', findings: 'Clean' },
          actorUserId: signer1.id,
        });
        assert.equal(updatedDraft.tail, 'N701AB');
        assert.equal(updatedDraft.data.findings, 'Clean');
        assert.ok((await repo.listSubmissions({ open: true })).some((s) => s.id === draft.id));

        const png0 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
        const pdf0 = Buffer.from('%PDF-1.7\n% stage0\n');
        const sigSha0 = '1'.repeat(64);
        const pdfSha0 = '2'.repeat(64);
        const signedAt0 = '2026-12-07T10:00:00.000Z';
        const stageData0 = { tail: 'N701AB', findings: 'Clean', sig1: { signed: true } };
        const fieldsHash0 = computeStageFieldsHash({ stageId: 'inspect', stageIndex: 0, prevHash: null, stageData: stageData0, signatureSha256: sigSha0 });
        const stageHash0 = computeStageHash({
          submissionId: draft.id,
          formId: 'staged-contract',
          formVersion: 1,
          stageId: 'inspect',
          stageIndex: 0,
          prevHash: null,
          fieldsHash: fieldsHash0,
          signerUserId: signer1.id,
          signerName: signer1.displayName,
          signedAt: signedAt0,
          signatureIntent: 'Inspect intent',
          signatureSha256: sigSha0,
          pdfSha256: pdfSha0,
        });

        const r0 = await repo.recordStageSignature({
          submissionId: draft.id,
          expectedStageIndex: 0,
          stageId: 'inspect',
          nextStageId: 'release',
          nextStatus: 'in_progress',
          data: stageData0,
          tail: 'N701AB',
          signerUserId: signer1.id,
          signerName: signer1.displayName,
          signedAt: signedAt0,
          signatureIntent: 'Inspect intent',
          signatureSha256: sigSha0,
          signaturePng: png0,
          stageData: stageData0,
          fieldsHash: fieldsHash0,
          prevHash: null,
          stageHash: stageHash0,
          pdfSha256: pdfSha0,
          signedPdf: pdf0,
        });
        assert.equal(r0.submission.status, 'in_progress');
        assert.equal(r0.submission.currentStageIndex, 1);
        assert.equal(r0.submission.currentStageId, 'release');
        assert.deepEqual(await repo.getSubmissionStageSignaturePng(draft.id, 0), png0);
        assert.deepEqual(await repo.getSubmissionStagePdf(draft.id, 0), pdf0);

        // in_progress guards: cannot revert to draft, cannot change tail/user_id, can still update active stage data
        await assert.rejects(repo.setSubmissionStatus(draft.id, 'draft'), /revert/);
        await assert.rejects(repo._raw(`UPDATE submissions SET tail = 'N999ZZ' WHERE id = ${p(1)}`, [draft.id]), /immutable/);
        await assert.rejects(repo._raw(`UPDATE submissions SET user_id = ${p(1)} WHERE id = ${p(2)}`, [signer2.id, draft.id]), /immutable/);
        const r0Updated = await repo.updateSubmissionDraft({
          id: draft.id,
          tail: 'N999ZZ', // ignored because status is in_progress
          data: { ...stageData0, release_note: 'WIP' },
          actorUserId: signer2.id,
        });
        assert.equal(r0Updated.tail, 'N701AB');
        assert.equal(r0Updated.data.release_note, 'WIP');

        // Stale stage index is rejected with 409
        await assert.rejects(
          repo.recordStageSignature({
            submissionId: draft.id,
            expectedStageIndex: 0,
            stageId: 'inspect',
            nextStageId: 'release',
            nextStatus: 'in_progress',
            data: stageData0,
            signerUserId: signer1.id,
            signerName: signer1.displayName,
            signedAt: signedAt0,
            signatureSha256: sigSha0,
            signaturePng: png0,
            stageData: stageData0,
            fieldsHash: fieldsHash0,
            prevHash: null,
            stageHash: stageHash0,
            pdfSha256: pdfSha0,
            signedPdf: pdf0,
          }),
          (err) => err.code === 'stage_out_of_order' && err.status === 409,
        );

        // Sign stage 1 -> submitted
        const png1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]);
        const pdf1 = Buffer.from('%PDF-1.7\n% stage1\n');
        const sigSha1 = '3'.repeat(64);
        const pdfSha1 = '4'.repeat(64);
        const signedAt1 = '2026-12-07T11:00:00.000Z';
        const stageData1 = { release_note: 'Cleared', sig2: { signed: true } };
        const fieldsHash1 = computeStageFieldsHash({ stageId: 'release', stageIndex: 1, prevHash: stageHash0, stageData: stageData1, signatureSha256: sigSha1 });
        const stageHash1 = computeStageHash({
          submissionId: draft.id,
          formId: 'staged-contract',
          formVersion: 1,
          stageId: 'release',
          stageIndex: 1,
          prevHash: stageHash0,
          fieldsHash: fieldsHash1,
          signerUserId: signer2.id,
          signerName: signer2.displayName,
          signedAt: signedAt1,
          signatureIntent: null,
          signatureSha256: sigSha1,
          pdfSha256: pdfSha1,
        });

        const r1 = await repo.recordStageSignature({
          submissionId: draft.id,
          expectedStageIndex: 1,
          stageId: 'release',
          nextStageId: null,
          nextStatus: 'submitted',
          data: { ...stageData0, ...stageData1 },
          signerUserId: signer2.id,
          signerName: signer2.displayName,
          signedAt: signedAt1,
          signatureIntent: null,
          signatureSha256: sigSha1,
          signaturePng: png1,
          stageData: stageData1,
          fieldsHash: fieldsHash1,
          prevHash: stageHash0,
          stageHash: stageHash1,
          pdfSha256: pdfSha1,
          signedPdf: pdf1,
        });
        assert.equal(r1.submission.status, 'submitted');
        assert.equal((await repo.listSubmissionSignatures(draft.id)).length, 2);

        // submission_signatures is strictly append-only
        await assert.rejects(
          repo._raw(`UPDATE submission_signatures SET signer_name = 'Evil' WHERE submission_id = ${p(1)}`, [draft.id]),
          /append-only/,
        );
        await assert.rejects(
          repo._raw(`DELETE FROM submission_signatures WHERE submission_id = ${p(1)}`, [draft.id]),
          /append-only/,
        );

        // Void unserialized submitted record (reason required) + discard draft (reason optional)
        await assert.rejects(repo.voidSubmission({ id: draft.id, reason: '  ', voidedBy: signer2.id }), (e) => e.code === 'reason_required');
        const voided = await repo.voidSubmission({ id: draft.id, reason: 'Duplicate', voidedBy: signer2.id });
        assert.equal(voided.status, 'void');
        assert.equal(voided.voidReason, 'Duplicate');
        assert.equal(voided.voidedBy, signer2.id);

        const d2 = await repo.createSubmission({
          formId: 'staged-contract',
          formVersion: 1,
          templateSha256: 'c'.repeat(64),
          userId: signer1.id,
          status: 'draft',
          data: {},
          stageCount: 2,
          currentStageIndex: 0,
          currentStageId: 'inspect',
        });
        const discarded = await repo.voidSubmission({ id: d2.id, voidedBy: signer1.id });
        assert.equal(discarded.status, 'void');
        assert.equal(discarded.voidReason, null);

        const chainReport = await repo.verifyStageChains();
        assert.equal(chainReport.ok, true);
        assert.equal(chainReport.checkedStages, 2);

        const finalHits = await repo.findSubmissionsByPdfSha256(pdfSha1);
        assert.equal(finalHits.length, 1);
        assert.equal(finalHits[0].submission.id, draft.id);
        assert.equal(finalHits[0].matchScope, 'final');
        assert.equal(finalHits[0].matchedStageIndex, null);

        const stageHits = await repo.findSubmissionsByPdfSha256(pdfSha0);
        assert.equal(stageHits.length, 1);
        assert.equal(stageHits[0].submission.id, draft.id);
        assert.equal(stageHits[0].matchScope, 'stage');
        assert.equal(stageHits[0].matchedStageIndex, 0);

        assert.deepEqual(await repo.findSubmissionsByPdfSha256('0'.repeat(64)), []);
        assert.deepEqual(await repo.findSubmissionsByPdfSha256('bad'), []);
      });
    });

    describe('linked forms & lockstep serials', () => {
      it('links child to parent, allocates serial once in lockstep, filters by serial/exclude, and cascades void', async () => {
        const pilot = await repo.createUser({ email: 'link-pilot@example.com', displayName: 'Link Pilot', role: 'pilot' });
        await repo.upsertForm({ id: 'parent-log', title: 'Parent Log', version: 1, templateSha256: 'd'.repeat(64) });
        await repo.upsertForm({ id: 'child-release', title: 'Child Release', version: 1, templateSha256: 'e'.repeat(64) });
        await repo.configureSerialScope({ scope: 'N777LF', prefix: '7LF ', padding: 4, startNumber: 1 });

        const parent = await repo.createSubmission({
          formId: 'parent-log',
          formVersion: 1,
          templateSha256: 'd'.repeat(64),
          userId: pilot.id,
          tail: null,
          status: 'draft',
          data: {},
        });

        // Creating a linked child syncs tail onto an untailed parent draft and enforces uniqueChildForm + tail match
        const child = await repo.createLinkedSubmission({
          parentSubmissionId: parent.id,
          expectedParentFormId: 'parent-log',
          uniqueChildForm: true,
          formId: 'child-release',
          formVersion: 1,
          templateSha256: 'e'.repeat(64),
          userId: pilot.id,
          tail: 'N777LF',
          status: 'draft',
          data: { tail: 'N777LF' },
        });
        assert.equal(child.parentSubmissionId, parent.id);
        assert.equal((await repo.getSubmission(parent.id)).tail, 'N777LF');

        await assert.rejects(
          repo.createLinkedSubmission({
            parentSubmissionId: parent.id,
            expectedParentFormId: 'parent-log',
            uniqueChildForm: true,
            formId: 'child-release',
            formVersion: 1,
            templateSha256: 'e'.repeat(64),
          }),
          (e) => e.code === 'already_linked',
        );
        await assert.rejects(
          repo.createLinkedSubmission({
            parentSubmissionId: child.id,
            formId: 'child-release',
            formVersion: 1,
            templateSha256: 'e'.repeat(64),
          }),
          (e) => e.code === 'nested_link',
        );
        await assert.rejects(
          repo.createLinkedSubmission({
            parentSubmissionId: parent.id,
            expectedParentFormId: 'other-form',
            formId: 'child-release',
            formVersion: 1,
            templateSha256: 'e'.repeat(64),
          }),
          (e) => e.code === 'wrong_parent_form',
        );
        await assert.rejects(
          repo.createLinkedSubmission({
            parentSubmissionId: parent.id,
            formId: 'child-release',
            formVersion: 1,
            templateSha256: 'e'.repeat(64),
            tail: 'N999XX',
          }),
          (e) => e.code === 'tail_mismatch',
        );

        // excludeWithChildForm omits parent that already has an active child-release
        const availBefore = await repo.listSubmissions({ formId: 'parent-log', excludeWithChildForm: 'child-release' });
        assert.equal(availBefore.some((s) => s.id === parent.id), false);

        // Allocate serial via child first; parent inherits it without allocating a second number
        const firstClaim = await repo.ensureSubmissionSerial({
          submissionId: child.id,
          scope: 'N777LF',
          prefix: '7LF ',
          padding: 4,
          startNumber: 1,
          issuedBy: pilot.id,
        });
        assert.equal(firstClaim.allocated, true);
        assert.equal(firstClaim.rootSubmissionId, parent.id);
        assert.equal(firstClaim.serial.formatted, '7LF 0001');

        const secondClaim = await repo.ensureSubmissionSerial({
          submissionId: parent.id,
          scope: 'N777LF',
          prefix: '7LF ',
          padding: 4,
          startNumber: 1,
          issuedBy: pilot.id,
        });
        assert.equal(secondClaim.allocated, false);
        assert.equal(secondClaim.serial.id, firstClaim.serial.id);
        assert.equal((await repo.listSerials({ scope: 'N777LF' })).length, 1);

        // Tail is locked once serial is issued, and neither parent nor child can be discarded via voidSubmission
        await assert.rejects(
          repo.updateSubmissionDraft({ id: child.id, tail: 'N888ZZ', data: { tail: 'N888ZZ' } }),
          (e) => e.code === 'tail_locked',
        );
        await assert.rejects(repo.voidSubmission({ id: child.id, voidedBy: pilot.id }), (e) => e.code === 'has_serial');
        await assert.rejects(repo.voidSubmission({ id: parent.id, voidedBy: pilot.id }), (e) => e.code === 'has_serial');

        // Both parent and child appear when searching by serial, and listLinkedSubmissions returns the child
        const bySerial = await repo.listSubmissions({ serial: '7LF 0001' });
        assert.deepEqual(
          bySerial.map((s) => s.id).sort((a, b) => a - b),
          [parent.id, child.id],
        );
        const children = await repo.listLinkedSubmissions(parent.id);
        assert.deepEqual(children.map((c) => c.id), [child.id]);

        // Voiding the shared serial voids both parent and child with one reason & one submission.void audit entry
        await repo.voidSerial({ scope: 'N777LF', number: 1, reason: 'Spoiled trip', voidedBy: pilot.id });
        const voidedParent = await repo.getSubmission(parent.id);
        const voidedChild = await repo.getSubmission(child.id);
        assert.equal(voidedParent.status, 'void');
        assert.equal(voidedParent.voidReason, 'Spoiled trip');
        assert.equal(voidedChild.status, 'void');
        assert.equal(voidedChild.voidReason, 'Spoiled trip');
        assert.equal(voidedChild.serialStatus, 'void');

        const voidAudit = await repo.listAudit({ entityType: 'serial', entityId: 'N777LF:1' });
        const serialVoid = voidAudit.find((a) => a.action === 'serial.void');
        assert.deepEqual(serialVoid.details.linkedSubmissionIds, [child.id]);
        const subAudit = await repo.listAudit({ entityType: 'submission', entityId: parent.id });
        assert.equal(subAudit.filter((a) => a.action === 'submission.void').length, 1);
        assert.deepEqual(subAudit.find((a) => a.action === 'submission.void').details.linkedSubmissionIds, [child.id]);

        // Discarding an unserialized parent draft cascades to its unsigned child draft
        const p2 = await repo.createSubmission({ formId: 'parent-log', formVersion: 1, templateSha256: 'd'.repeat(64), tail: 'N777LF', status: 'draft', data: {} });
        const c2 = await repo.createLinkedSubmission({ parentSubmissionId: p2.id, formId: 'child-release', formVersion: 1, templateSha256: 'e'.repeat(64), status: 'draft', data: {} });
        await repo.voidSubmission({ id: p2.id, voidedBy: pilot.id });
        assert.equal((await repo.getSubmission(p2.id)).status, 'void');
        assert.equal((await repo.getSubmission(c2.id)).status, 'void');
      });
    });

    describe('Forms Vault & per-form serial scopes', () => {
      it('persists custom form definitions and template PDFs in DB without overwriting admin active/serialConfig on upsertForm', async () => {
        const admin = await repo.createUser({ email: 'vault-admin@example.com', displayName: 'Vault Admin', role: 'admin' });
        const pdfBytes = Buffer.from('%PDF-1.4\n%vault-test\n');
        const customDef = {
          id: 'patient-intake',
          title: 'Patient Intake',
          version: 1,
          template: 'template.pdf',
          templateSha256: 'a'.repeat(64),
          fields: [{ name: 'patient_name', label: 'Patient', type: 'input', widget: 'text', source: 'data' }],
        };

        const saved = await repo.saveVaultForm({
          id: 'patient-intake',
          title: 'Patient Intake',
          version: 1,
          templateSha256: 'a'.repeat(64),
          origin: 'custom',
          category: 'Healthcare',
          status: 'configured',
          active: false,
          definition: customDef,
          templatePdf: pdfBytes,
        });
        assert.equal(saved.active, false);
        assert.equal(saved.origin, 'custom');
        assert.equal(saved.category, 'Healthcare');
        assert.equal(saved.hasDefinition, true);
        assert.equal(saved.hasTemplatePdf, true);

        const bundle = await repo.getFormBundle('patient-intake');
        assert.deepEqual(bundle.definition, customDef);
        assert.deepEqual(bundle.templatePdf, pdfBytes);

        // Activate and save serialConfig
        const activated = await repo.setFormActive({ id: 'patient-intake', active: true, actorUserId: admin.id });
        assert.equal(activated.active, true);
        assert.ok(activated.activatedAt);

        const serialCfg = {
          mode: 'lines',
          single: { prefix: '', padding: 5, startNumber: 1 },
          lines: { lineSource: 'picker', scopeField: null, scopeLabel: 'Physician', allowAdHocLines: false, prefixTemplate: '', padding: 4, startNumber: 1 },
        };
        const withCfg = await repo.setFormSerialConfig({ id: 'patient-intake', serialConfig: serialCfg, actorUserId: admin.id });
        assert.deepEqual(withCfg.serialConfig, serialCfg);

        // Boot-time upsertForm preserves active, serialConfig, and DB definition/template
        await repo.upsertForm({
          id: 'patient-intake',
          title: 'Patient Intake',
          version: 1,
          templateSha256: 'a'.repeat(64),
        });
        const reloaded = await repo.getVaultForm('patient-intake');
        assert.equal(reloaded.active, true);
        assert.deepEqual(reloaded.serialConfig, serialCfg);
        assert.equal(reloaded.hasDefinition, true);
      });

      it('isolates per-form serial scopes across forms, enforces monotonic START, adopts legacy bare scopes, and filters ledger by formId', async () => {
        const admin = await repo.createUser({ email: 'sc-admin@example.com', displayName: 'Scope Admin', role: 'admin' });
        await repo.upsertForm({ id: 'form-alpha', title: 'Form Alpha', version: 1, templateSha256: 'a'.repeat(64) });
        await repo.upsertForm({ id: 'form-beta', title: 'Form Beta', version: 1, templateSha256: 'b'.repeat(64) });
        await repo.upsertForm({ id: 'legacy-adopt', title: 'Legacy Adopt', version: 1, templateSha256: 'c'.repeat(64) });

        // Both forms can share the same lineKey ('DR-SMITH' or 'default') with completely isolated counters
        const alphaSmith = await repo.configureFormSerialScope({
          formId: 'form-alpha',
          lineKey: 'dr-smith',
          label: 'Dr. Smith',
          prefix: 'A-SM-',
          padding: 4,
          startNumber: 10,
          actorUserId: admin.id,
        });
        const betaSmith = await repo.configureFormSerialScope({
          formId: 'form-beta',
          lineKey: 'DR-SMITH',
          label: 'Dr. Smith (Beta)',
          prefix: 'B-SM-',
          padding: 4,
          startNumber: 500,
          actorUserId: admin.id,
        });
        assert.equal(alphaSmith.scope, 'form-alpha:DR-SMITH');
        assert.equal(betaSmith.scope, 'form-beta:DR-SMITH');

        const sA1 = await repo.allocateSerial({ scope: alphaSmith.scope, issuedBy: admin.id });
        const sB1 = await repo.allocateSerial({ scope: betaSmith.scope, issuedBy: admin.id });
        assert.equal(sA1.formatted, 'A-SM-0010');
        assert.equal(sB1.formatted, 'B-SM-0500');

        // Lowering START never moves counter backwards
        const lowered = await repo.configureFormSerialScope({
          formId: 'form-alpha',
          lineKey: 'DR-SMITH',
          label: 'Dr. Smith',
          prefix: 'A-SM-',
          padding: 4,
          startNumber: 2,
          actorUserId: admin.id,
        });
        assert.equal(lowered.nextNumber, 11);

        // Archiving and reactivating a line
        const archived = await repo.setSerialScopeActive({ scope: alphaSmith.scope, active: false, actorUserId: admin.id });
        assert.equal(archived.active, false);
        const reactivated = await repo.setSerialScopeActive({ scope: alphaSmith.scope, active: true, actorUserId: admin.id });
        assert.equal(reactivated.active, true);

        // Adopt an existing legacy unscoped scope in place without changing its scope key or next_number
        await repo.configureSerialScope({ scope: 'N555AD', prefix: '5AD ', padding: 6, startNumber: 40, actorUserId: admin.id });
        await repo.allocateSerial({ scope: 'N555AD', issuedBy: admin.id });
        const adopted = await repo.configureFormSerialScope({
          formId: 'legacy-adopt',
          lineKey: 'N555AD',
          label: 'N555AD',
          prefix: '5AD ',
          padding: 6,
          startNumber: 40,
          adoptLegacyScope: 'N555AD',
          actorUserId: admin.id,
        });
        assert.equal(adopted.scope, 'N555AD');
        assert.equal(adopted.formId, 'legacy-adopt');
        assert.equal(adopted.lineKey, 'N555AD');
        assert.equal(adopted.nextNumber, 41);

        // Ledger filters cleanly by formId and lineKey
        const alphaLedger = await repo.listSerialLedger({ formId: 'form-alpha' });
        assert.equal(alphaLedger.length, 1);
        assert.equal(alphaLedger[0].formatted, 'A-SM-0010');
        assert.equal(alphaLedger[0].scopeFormId, 'form-alpha');
        assert.equal(alphaLedger[0].scopeLineKey, 'DR-SMITH');

        const betaLedger = await repo.listSerialLedger({ formId: 'form-beta', lineKey: 'DR-SMITH' });
        assert.equal(betaLedger.length, 1);
        assert.equal(betaLedger[0].formatted, 'B-SM-0500');

        assert.equal((await repo.verifyAuditChain()).ok, true);
      });
    });

    describe('delivery destinations, outbox jobs, download tokens, and batch completion', () => {
      it('manages destinations (without leaking secrets), outbox jobs, stale claim recovery, retry, download tokens, and batch locking', async () => {
        const admin = await repo.createUser({ email: 'deliv-admin@example.com', displayName: 'Deliv Admin', role: 'admin' });
        await repo.upsertForm({ id: 'deliv-form', title: 'Delivery Form', version: 1, templateSha256: 'e'.repeat(64) });

        // Destination CRUD & secret isolation
        const emailDest = await repo.createDeliveryDestination({
          name: 'Ops Mail',
          adapter: 'email',
          scopeType: 'org',
          events: ['form.signed', 'batch.completed'],
          enabled: true,
          config: { to: ['ops@example.com'] },
          actorUserId: admin.id,
        });
        assert.equal(emailDest.hasSecret, false);

        const hookDest = await repo.createDeliveryDestination({
          name: 'Form Webhook',
          adapter: 'webhook',
          scopeType: 'form',
          formId: 'deliv-form',
          events: ['form.signed'],
          enabled: true,
          config: { url: 'https://hooks.example.com/ingest' },
          secretEncrypted: 'v1:encrypted-blob',
          secretHint: '…1234',
          actorUserId: admin.id,
        });
        assert.equal(hookDest.hasSecret, true);
        assert.equal(hookDest.secretHint, '…1234');
        assert.equal('secretEncrypted' in hookDest, false);

        const withSec = await repo.getDeliveryDestination(hookDest.id, { includeSecret: true });
        assert.equal(withSec.secretEncrypted, 'v1:encrypted-blob');
        assert.equal((await repo.getDeliveryDestination(hookDest.id)).secretEncrypted, undefined);

        const batchTargets = await repo.listDeliveryDestinations({ enabledOnly: true, eventType: 'batch.completed' });
        assert.deepEqual(batchTargets.map((d) => d.id), [emailDest.id]);

        const updatedHook = await repo.updateDeliveryDestination(hookDest.id, {
          name: 'Form Webhook v2',
          enabled: false,
          actorUserId: admin.id,
        });
        assert.equal(updatedHook.name, 'Form Webhook v2');
        assert.equal(updatedHook.enabled, false);
        assert.equal((await repo.listDeliveryDestinations({ enabledOnly: true })).length, 1);

        // Idempotent job enqueue + claim + stale lock recovery + dead + retry
        const first = await repo.enqueueDeliveryJob({
          destinationId: emailDest.id,
          destinationName: emailDest.name,
          adapter: 'email',
          eventType: 'form.signed',
          entityType: 'submission',
          entityId: 42,
          formId: 'deliv-form',
          idempotencyKey: 'form.signed:42:dest:' + emailDest.id,
          maxAttempts: 3,
          payloadMeta: { submissionId: 42 },
          createdBy: admin.id,
        });
        assert.equal(first.created, true);
        assert.equal(first.job.status, 'pending');

        const dup = await repo.enqueueDeliveryJob({
          destinationId: emailDest.id,
          destinationName: emailDest.name,
          adapter: 'email',
          eventType: 'form.signed',
          entityType: 'submission',
          entityId: 42,
          formId: 'deliv-form',
          idempotencyKey: 'form.signed:42:dest:' + emailDest.id,
        });
        assert.equal(dup.created, false);
        assert.equal(dup.job.id, first.job.id);

        const t0 = new Date(Date.now() + 5000);
        const claimed = await repo.claimDueDeliveryJobs({ limit: 5, workerId: 'w1', now: t0.toISOString(), staleBefore: new Date(t0.getTime() - 300_000).toISOString() });
        assert.equal(claimed.length, 1);
        assert.equal(claimed[0].status, 'processing');
        assert.equal(claimed[0].attempts, 1);

        // Stale claim recovery when locked_at <= staleBefore
        const tFuture = new Date(t0.getTime() + 600_000);
        const recovered = await repo.claimDueDeliveryJobs({
          limit: 5,
          workerId: 'w2',
          now: tFuture.toISOString(),
          staleBefore: new Date(tFuture.getTime() - 300_000).toISOString(),
        });
        assert.equal(recovered.length, 1);
        assert.equal(recovered[0].attempts, 2);
        assert.equal(recovered[0].lockedBy, 'w2');

        // Future nextAttemptAt skipped until due
        const nextRetry = new Date(tFuture.getTime() + 60_000).toISOString();
        const failed = await repo.completeDeliveryJob(recovered[0].id, {
          status: 'failed',
          nextAttemptAt: nextRetry,
          lastError: 'HTTP 503',
          responseStatus: 503,
        });
        assert.equal(failed.status, 'failed');
        const notDueYet = await repo.claimDueDeliveryJobs({ limit: 5, workerId: 'w2', now: tFuture.toISOString() });
        assert.equal(notDueYet.length, 0);

        const dead = await repo.completeDeliveryJob(failed.id, {
          status: 'dead',
          completedAt: tFuture.toISOString(),
          lastError: 'HTTP 400',
          responseStatus: 400,
        });
        assert.equal(dead.status, 'dead');

        const retried = await repo.retryDeliveryJob(dead.id, { now: tFuture.toISOString(), actorUserId: admin.id });
        assert.equal(retried.status, 'pending');
        assert.equal(retried.lastError, null);
        assert.equal(retried.maxAttempts, 3);

        const counts = await repo.getDeliveryJobCounts({ formId: 'deliv-form' });
        assert.equal(counts.pending, 1);
        assert.equal(counts.total, 1);

        // Mark succeeded -> retry rejected 409
        const claimedAgain = await repo.claimDeliveryJobById(retried.id, { workerId: 'w3', now: tFuture.toISOString() });
        assert.equal(claimedAgain.attempts, 3);
        const done = await repo.completeDeliveryJob(retried.id, { status: 'succeeded', completedAt: tFuture.toISOString(), responseStatus: 200 });
        assert.equal(done.status, 'succeeded');
        await assert.rejects(repo.retryDeliveryJob(done.id, { actorUserId: admin.id }), (e) => e.status === 409);

        // Download tokens
        const unexpired = new Date(tFuture.getTime() + 900_000).toISOString();
        const expired = new Date(tFuture.getTime() - 10_000).toISOString();
        await repo.createDeliveryDownloadToken({ tokenSha256: '1'.repeat(64), jobId: done.id, entityType: 'submission', entityId: 42, expiresAt: unexpired });
        await repo.createDeliveryDownloadToken({ tokenSha256: '2'.repeat(64), jobId: done.id, entityType: 'submission', entityId: 42, expiresAt: expired });
        const hit = await repo.consumeDeliveryDownloadToken('1'.repeat(64), { now: tFuture.toISOString() });
        assert.equal(hit.downloadCount, 1);
        assert.equal(await repo.consumeDeliveryDownloadToken('2'.repeat(64), { now: tFuture.toISOString() }), null);
        assert.equal(await repo.deleteExpiredDeliveryDownloadTokens({ now: tFuture.toISOString() }), 1);

        // Deleting destination keeps job history with destinationId = null
        assert.equal(await repo.deleteDeliveryDestination(hookDest.id, { actorUserId: admin.id }), true);
        assert.equal(await repo.deleteDeliveryDestination(hookDest.id, { actorUserId: admin.id }), false);

        // Batch completion checks
        const batch = await repo.createBatch({ serialScope: 'DA', createdBy: admin.id });
        await assert.rejects(repo.completeBatch(batch.id, { completedBy: admin.id }), (e) => e.code === 'no_signed_documents');
        const bDoc = await repo.addBatchDocument({
          batchId: batch.id,
          filename: 'letter.pdf',
          pdf: Buffer.from('%PDF-1.4\n'),
          sha256: 'a'.repeat(64),
          pageCount: 1,
          maxDocuments: 50,
          maxTotalBytes: 50_000_000,
        });
        const claimB = await repo.claimDocumentSerial({
          documentId: bDoc.id,
          scope: 'DA',
          prefix: 'DA-',
          padding: 4,
          startNumber: 1,
          claimedAt: tFuture.toISOString(),
          staleBefore: t0.toISOString(),
          issuedBy: admin.id,
        });
        await repo.completeDocumentSigning({
          documentId: bDoc.id,
          serialId: claimB.serial.id,
          signedPdf: Buffer.from('%PDF-1.4\nsigned\n'),
          signedSha256: 'b'.repeat(64),
          signedAt: tFuture.toISOString(),
          signerName: 'Deliv Admin',
          signatureSha256: 'c'.repeat(64),
          placement: { page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
          actorUserId: admin.id,
        });
        const completed1 = await repo.completeBatch(batch.id, { completedAt: tFuture.toISOString(), completedBy: admin.id });
        assert.equal(completed1.alreadyCompleted, false);
        assert.ok(completed1.batch.completedAt);
        const completed2 = await repo.completeBatch(batch.id, { completedAt: tFuture.toISOString(), completedBy: admin.id });
        assert.equal(completed2.alreadyCompleted, true);

        assert.equal((await repo.verifyAuditChain()).ok, true);
      });
    });

    describe('agent invites and signer filtering', () => {
      it('filters submissions case-insensitively by signer substring', async () => {
        await repo.upsertForm({ id: 'tech-log-form1', title: 'Form 1', version: 2, templateSha256: 'b'.repeat(64) });
        const s1 = await repo.createSubmission({
          formId: 'tech-log-form1',
          formVersion: 2,
          templateSha256: 'b'.repeat(64),
          tail: 'N701AA',
          data: { origin: 'KTEB' },
          signerName: 'Capt. Morgan Avery',
          signedAt: '2026-12-10T12:00:00.000Z',
        });
        await repo.createSubmission({
          formId: 'tech-log-form1',
          formVersion: 2,
          templateSha256: 'b'.repeat(64),
          tail: 'N701AA',
          data: { origin: 'KBOS' },
          signerName: 'Alex Vance',
          signedAt: '2026-12-10T13:00:00.000Z',
        });
        const hits = await repo.listSubmissions({ tail: 'N701AA', signer: 'morgan' });
        assert.equal(hits.length, 1);
        assert.equal(hits[0].id, s1.id);
      });

      it('enforces single-use atomic redemption, expiry, revocation, inactive rollback, and audit chain integrity', async () => {
        const admin = await repo.createUser({ email: 'inv-admin@example.com', displayName: 'Invite Admin', role: 'admin' });
        const viewer = await repo.createUser({ email: 'inv-viewer@example.com', displayName: 'Invite Viewer', role: 'viewer' });
        const inactive = await repo.createUser({ email: 'inv-off@example.com', displayName: 'Off Crew', role: 'pilot', active: false });

        const now = '2026-12-12T10:00:00.000Z';
        const future = '2026-12-12T10:15:00.000Z';
        const past = '2026-12-12T09:59:00.000Z';

        const inv1 = await repo.createAgentInvite({
          codeSha256: 'a'.repeat(64),
          codePrefix: 'r4fi_aaaaaaa',
          scopes: ['records:read', 'forms:read'],
          label: 'Owner Bot',
          targetUserId: admin.id,
          createdByUserId: admin.id,
          expiresAt: future,
          tokenExpiresInDays: 30,
        });
        assert.equal(inv1.label, 'Owner Bot');
        assert.deepEqual(inv1.scopes, ['records:read', 'forms:read']);
        assert.equal(inv1.consumedAt, null);
        assert.equal(inv1.issuedTokenId, null);

        const listed = await repo.listAgentInvites();
        assert.ok(listed.some((x) => x.id === inv1.id));
        assert.equal((await repo.getAgentInvite(inv1.id)).codePrefix, 'r4fi_aaaaaaa');

        // Unknown code rejected
        await assert.rejects(
          repo.redeemAgentInvite({
            codeSha256: 'f'.repeat(64),
            now,
            agentName: 'Ghost',
            tokenPrefix: 'r4f_ghost',
            tokenSha256: '0'.repeat(64),
          }),
          (e) => e.code === 'invalid_invite' && e.status === 401,
        );

        // Single-use redemption mints scoped API token atomically
        const redeemed = await repo.redeemAgentInvite({
          codeSha256: 'a'.repeat(64),
          now,
          agentName: 'Claude Code',
          tokenPrefix: 'r4f_tok11111',
          tokenSha256: '1'.repeat(64),
        });
        assert.equal(redeemed.user.id, admin.id);
        assert.equal(redeemed.tokenRecord.tokenPrefix, 'r4f_tok11111');
        assert.deepEqual(redeemed.tokenRecord.scopes, ['records:read', 'forms:read']);
        assert.ok(redeemed.tokenRecord.expiresAt);
        assert.equal(redeemed.invite.consumedAgentName, 'Claude Code');
        assert.equal(redeemed.invite.issuedTokenId, redeemed.tokenRecord.id);

        // Replay rejected (409 invite_consumed)
        await assert.rejects(
          repo.redeemAgentInvite({
            codeSha256: 'a'.repeat(64),
            now,
            agentName: 'Replay',
            tokenPrefix: 'r4f_replay',
            tokenSha256: '2'.repeat(64),
          }),
          (e) => e.code === 'invite_consumed' && e.status === 409,
        );

        // Revoking already consumed invite fails (409 already_consumed)
        await assert.rejects(
          repo.revokeAgentInvite(inv1.id, now),
          (e) => e.code === 'already_consumed' && e.status === 409,
        );

        // Expired invite fails (410 invite_expired)
        await repo.createAgentInvite({
          codeSha256: 'b'.repeat(64),
          codePrefix: 'r4fi_expired',
          scopes: ['records:read'],
          label: 'Expired Bot',
          targetUserId: viewer.id,
          createdByUserId: admin.id,
          expiresAt: past,
        });
        await assert.rejects(
          repo.redeemAgentInvite({
            codeSha256: 'b'.repeat(64),
            now,
            agentName: 'Late',
            tokenPrefix: 'r4f_late',
            tokenSha256: '3'.repeat(64),
          }),
          (e) => e.code === 'invite_expired' && e.status === 410,
        );

        // Revoked invite fails (410 invite_revoked) and cannot be double-revoked
        const invRev = await repo.createAgentInvite({
          codeSha256: 'c'.repeat(64),
          codePrefix: 'r4fi_revoke1',
          scopes: ['records:read'],
          label: 'Revokable Bot',
          targetUserId: viewer.id,
          createdByUserId: admin.id,
          expiresAt: future,
        });
        const revoked = await repo.revokeAgentInvite(invRev.id, now);
        assert.ok(revoked.revokedAt);
        await assert.rejects(
          repo.revokeAgentInvite(invRev.id, now),
          (e) => e.code === 'already_revoked' && e.status === 409,
        );
        await assert.rejects(
          repo.redeemAgentInvite({
            codeSha256: 'c'.repeat(64),
            now,
            agentName: 'Revoked',
            tokenPrefix: 'r4f_rev',
            tokenSha256: '4'.repeat(64),
          }),
          (e) => e.code === 'invite_revoked' && e.status === 410,
        );

        // Inactive user rejection rolls back consumption cleanly
        const invInactive = await repo.createAgentInvite({
          codeSha256: 'd'.repeat(64),
          codePrefix: 'r4fi_inactiv',
          scopes: ['records:read'],
          label: 'Inactive Target',
          targetUserId: inactive.id,
          createdByUserId: admin.id,
          expiresAt: future,
        });
        await assert.rejects(
          repo.redeemAgentInvite({
            codeSha256: 'd'.repeat(64),
            now,
            agentName: 'Blocked',
            tokenPrefix: 'r4f_blk',
            tokenSha256: '5'.repeat(64),
          }),
          (e) => e.code === 'inactive_user' && e.status === 403,
        );
        const afterRollback = await repo.getAgentInvite(invInactive.id);
        assert.equal(afterRollback.consumedAt, null);
        assert.equal(afterRollback.issuedTokenId, null);

        assert.equal((await repo.verifyAuditChain()).ok, true);
      });
    });

    describe('guest invites & per-form opt-in', () => {
      it('persists guest_signing_enabled opt-in and enforces atomic single-use guest invite consumption', async () => {
        const admin = await repo.createUser({ email: 'guest-admin@example.com', displayName: 'Guest Admin', role: 'admin' });
        await repo.upsertForm({
          id: 'guest-contract-form',
          title: 'Guest Contract Form',
          version: 1,
          templateSha256: 'a'.repeat(64),
        });
        const initialForm = await repo.getVaultForm('guest-contract-form');
        assert.equal(initialForm.guestSigningEnabled, false);

        // Toggle opt-in on and verify upsertForm does not overwrite it
        const enabledForm = await repo.setFormGuestSigning({ id: 'guest-contract-form', enabled: true, actorUserId: admin.id });
        assert.equal(enabledForm.guestSigningEnabled, true);
        await repo.upsertForm({
          id: 'guest-contract-form',
          title: 'Guest Contract Form',
          version: 2,
          templateSha256: 'b'.repeat(64),
          guestSigningEnabled: false,
        });
        assert.equal((await repo.getVaultForm('guest-contract-form')).guestSigningEnabled, true);

        const now = '2026-12-14T12:00:00.000Z';
        const future = '2026-12-15T12:00:00.000Z';
        const past = '2026-12-14T11:00:00.000Z';

        const inv = await repo.createGuestInvite({
          tokenSha256: '1'.repeat(64),
          tokenPrefix: 'r4fg_test001',
          formId: 'guest-contract-form',
          prefill: { customer: 'Acme LLC' },
          lockedFields: ['customer'],
          recipientName: 'Jordan',
          recipientEmail: 'jordan@example.com',
          requireEmailCode: true,
          expiresAt: future,
          createdByUserId: admin.id,
        });
        assert.equal(inv.formId, 'guest-contract-form');
        assert.deepEqual(inv.prefill, { customer: 'Acme LLC' });
        assert.deepEqual(inv.lockedFields, ['customer']);
        assert.equal(inv.requireEmailCode, true);

        // Email verification code + failed attempts counter
        await repo.setGuestInviteEmailCode({
          id: inv.id,
          emailCodeSha256: 'e'.repeat(64),
          emailCodeExpiresAt: future,
        });
        assert.equal(await repo.recordGuestInviteEmailCodeFailure(inv.id), 1);
        const byHash = await repo.getGuestInviteByTokenHash('1'.repeat(64));
        assert.equal(byHash.emailCodeSha256, 'e'.repeat(64));
        assert.equal(byHash.emailCodeAttempts, 1);

        // Atomic single-use claim + link submission
        const claimed = await repo.claimGuestInvite({
          tokenSha256: '1'.repeat(64),
          now,
          signerName: 'Jordan External',
          emailVerifiedAt: now,
        });
        assert.equal(claimed.signerName, 'Jordan External');
        assert.ok(claimed.consumedAt);
        assert.ok(claimed.emailVerifiedAt);

        const sub = await repo.createSubmission({
          formId: 'guest-contract-form',
          formVersion: 2,
          templateSha256: 'b'.repeat(64),
          userId: null,
          data: { customer: 'Acme LLC' },
          signerName: 'Jordan External',
          signedAt: now,
        });
        const linked = await repo.linkGuestInviteSubmission({ id: inv.id, submissionId: sub.id });
        assert.equal(linked.submissionId, sub.id);

        // Second claim fails with 409 invite_consumed
        await assert.rejects(
          repo.claimGuestInvite({ tokenSha256: '1'.repeat(64), now, signerName: 'Replay' }),
          (e) => e.code === 'invite_consumed' && e.status === 409,
        );

        // Expired & revoked invites reject with 410
        await repo.createGuestInvite({
          tokenSha256: '2'.repeat(64),
          tokenPrefix: 'r4fg_exp0001',
          formId: 'guest-contract-form',
          expiresAt: past,
          createdByUserId: admin.id,
        });
        await assert.rejects(
          repo.claimGuestInvite({ tokenSha256: '2'.repeat(64), now, signerName: 'Late' }),
          (e) => e.code === 'invite_expired' && e.status === 410,
        );

        const invRev = await repo.createGuestInvite({
          tokenSha256: '3'.repeat(64),
          tokenPrefix: 'r4fg_rev0001',
          formId: 'guest-contract-form',
          expiresAt: future,
          createdByUserId: admin.id,
        });
        const revoked = await repo.revokeGuestInvite(invRev.id, now);
        assert.ok(revoked.revokedAt);
        await assert.rejects(
          repo.claimGuestInvite({ tokenSha256: '3'.repeat(64), now, signerName: 'Revoked' }),
          (e) => e.code === 'invite_revoked' && e.status === 410,
        );

        const listed = await repo.listGuestInvites({ formId: 'guest-contract-form' });
        assert.equal(listed.length, 3);
        assert.equal((await repo.verifyAuditChain()).ok, true);
      });
    });

    describe('password reset tokens', () => {
      it('creates, supersedes open tokens, consumes once, clears sessions, preserves role/MFA, and keeps audit chain valid', async () => {
        const admin = await repo.createUser({
          email: 'reset-admin@example.com',
          displayName: 'Reset Admin',
          role: 'admin',
          passwordHash: 'old-hash-1',
        });
        await repo.updateUser(admin.id, { mfaSecret: 'enc:secret:blob', mfaCounter: 42 });
        await repo.createSession({
          tokenSha256: 's'.repeat(64),
          userId: admin.id,
          expiresAt: '2026-12-20T00:00:00.000Z',
          mfaPending: 'pending:blob',
          mfaPendingExpires: '2026-12-16T00:10:00.000Z',
        });

        const t1 = await repo.createPasswordResetToken({
          userId: admin.id,
          tokenSha256: 'a'.repeat(64),
          expiresAt: '2026-12-16T01:00:00.000Z',
          requestedIp: '203.0.113.10',
          nowIso: '2026-12-16T00:00:00.000Z',
        });
        assert.equal(t1.userId, admin.id);

        // Issuing a second token revokes the first open token automatically
        const t2 = await repo.createPasswordResetToken({
          userId: admin.id,
          tokenSha256: 'b'.repeat(64),
          expiresAt: '2026-12-16T01:05:00.000Z',
          requestedIp: '203.0.113.10',
          nowIso: '2026-12-16T00:05:00.000Z',
        });
        assert.equal(t2.userId, admin.id);

        const r1 = await repo.getPasswordResetTokenByHash('a'.repeat(64));
        assert.ok(r1.token.revokedAt, 'superseded token should be revoked');
        await assert.rejects(
          repo.consumePasswordResetToken({
            tokenSha256: 'a'.repeat(64),
            newPasswordHash: 'new-hash-should-fail',
            nowIso: '2026-12-16T00:06:00.000Z',
          }),
          (e) => e.code === 'invalid_reset_token' && e.status === 400,
        );

        // Expired token rejected cleanly
        await repo.createPasswordResetToken({
          userId: admin.id,
          tokenSha256: 'c'.repeat(64),
          expiresAt: '2026-12-16T00:01:00.000Z',
          nowIso: '2026-12-16T00:00:00.000Z',
        });
        await assert.rejects(
          repo.consumePasswordResetToken({
            tokenSha256: 'c'.repeat(64),
            newPasswordHash: 'expired-hash',
            nowIso: '2026-12-16T00:10:00.000Z',
          }),
          (e) => e.code === 'invalid_reset_token' && e.status === 400,
        );

        // Issue active token, consume once -> updates password_hash, clears sessions, preserves role + active + mfaSecret
        await repo.createPasswordResetToken({
          userId: admin.id,
          tokenSha256: 'd'.repeat(64),
          expiresAt: '2026-12-16T01:00:00.000Z',
          nowIso: '2026-12-16T00:10:00.000Z',
        });
        const updated = await repo.consumePasswordResetToken({
          tokenSha256: 'd'.repeat(64),
          newPasswordHash: 'new-scrypt-hash-value',
          nowIso: '2026-12-16T00:15:00.000Z',
        });
        assert.equal(updated.role, 'admin');
        assert.equal(updated.active, true);
        assert.equal(updated.mfaEnabled, true);
        const authAfter = await repo.getUserAuth(admin.id);
        assert.equal(authAfter.passwordHash, 'new-scrypt-hash-value');
        assert.equal(authAfter.mfaSecret, 'enc:secret:blob');
        assert.equal(authAfter.mfaCounter, 42);
        assert.equal(await repo.getSessionByTokenHash('s'.repeat(64)), null);

        // Replay rejected
        await assert.rejects(
          repo.consumePasswordResetToken({
            tokenSha256: 'd'.repeat(64),
            newPasswordHash: 'replay-hash',
            nowIso: '2026-12-16T00:16:00.000Z',
          }),
          (e) => e.code === 'invalid_reset_token' && e.status === 400,
        );

        assert.equal((await repo.verifyAuditChain()).ok, true);
      });
    });

    describe('admin claim tokens', () => {
      it('tracks sends, revokes prior links, and consumes atomically inside claimInitialAdmin', async () => {
        const fresh = await open();
        try {
          await fresh.migrate();
          assert.equal(await fresh.hasAnyAdminClaimToken(), false);
          assert.equal(await fresh.hasSentAdminClaimToken(), false);

          const hashFail = '0'.repeat(64);
          const hash1 = '1'.repeat(64);
          const hash2 = '2'.repeat(64);
          const hashExp = '3'.repeat(64);

          // Unsent token revoked on failed send should not lock workspace
          const failedAttempt = await fresh.createAdminClaimToken({
            recipientEmail: 'owner@example.com',
            recipientName: 'Owner',
            tokenSha256: hashFail,
            expiresAt: '2026-12-20T00:00:00.000Z',
            reason: 'first_boot',
            nowIso: '2026-12-15T00:00:00.000Z',
          });
          assert.equal(await fresh.hasAnyAdminClaimToken(), true);
          assert.equal(await fresh.hasSentAdminClaimToken(), false);
          assert.equal(await fresh.revokeAdminClaimToken(failedAttempt.id, '2026-12-15T00:00:05.000Z'), true);
          assert.equal(await fresh.hasAnyAdminClaimToken(), false);

          // Mark second token as sent -> recorded in DB & hash-chained audit without token/hash leakage
          const t1 = await fresh.createAdminClaimToken({
            recipientEmail: 'owner@example.com',
            recipientName: 'Owner One',
            tokenSha256: hash1,
            expiresAt: '2026-12-20T00:00:00.000Z',
            reason: 'first_boot',
            nowIso: '2026-12-15T01:00:00.000Z',
          });
          await fresh.markAdminClaimTokenSent({
            id: t1.id,
            sentAt: '2026-12-15T01:00:01.000Z',
            auditAction: 'admin.welcome_sent',
            recipientEmail: 'owner@example.com',
            expiresAt: t1.expiresAt,
            reason: 'first_boot',
          });
          assert.equal(await fresh.hasSentAdminClaimToken(), true);
          assert.equal(await fresh.hasAnyAdminClaimToken(), true);
          assert.equal(
            (await fresh.getActiveAdminClaimTokenByHash(hash1, '2026-12-15T02:00:00.000Z'))?.recipientName,
            'Owner One',
          );

          // Resend revokes t1 automatically
          const t2 = await fresh.createAdminClaimToken({
            recipientEmail: 'owner@example.com',
            recipientName: 'Owner Two',
            tokenSha256: hash2,
            expiresAt: '2026-12-21T00:00:00.000Z',
            reason: 'operator_resend',
            nowIso: '2026-12-15T03:00:00.000Z',
          });
          assert.equal(await fresh.getActiveAdminClaimTokenByHash(hash1, '2026-12-15T03:01:00.000Z'), null);
          assert.equal((await fresh.getActiveAdminClaimTokenByHash(hash2, '2026-12-15T03:01:00.000Z'))?.id, t2.id);
          await fresh.markAdminClaimTokenSent({
            id: t2.id,
            sentAt: '2026-12-15T03:00:01.000Z',
            auditAction: 'admin.welcome_resent',
            recipientEmail: 'owner@example.com',
            expiresAt: t2.expiresAt,
            reason: 'operator_resend',
          });

          // Expired token is ignored by lookup and rejected by claimInitialAdmin
          const tExp = await fresh.createAdminClaimToken({
            recipientEmail: 'owner@example.com',
            tokenSha256: hashExp,
            expiresAt: '2026-12-15T04:00:00.000Z',
            nowIso: '2026-12-15T03:30:00.000Z',
          });
          assert.ok(tExp.id);
          assert.equal(await fresh.getActiveAdminClaimTokenByHash(hashExp, '2026-12-15T05:00:00.000Z'), null);
          await assert.rejects(
            fresh.claimInitialAdmin({
              email: 'owner@example.com',
              displayName: 'Owner',
              passwordHash: 'hash',
              claimTokenSha256: hashExp,
              nowIso: '2026-12-15T05:00:00.000Z',
            }),
            (e) => e.code === 'invalid_claim_token' && e.status === 403,
          );

          // Fresh token succeeds once in claimInitialAdmin; subsequent claim or token mint is rejected as already_claimed
          const hashGood = '4'.repeat(64);
          await fresh.createAdminClaimToken({
            recipientEmail: 'owner@example.com',
            tokenSha256: hashGood,
            expiresAt: '2026-12-20T00:00:00.000Z',
            nowIso: '2026-12-15T06:00:00.000Z',
          });
          const admin = await fresh.claimInitialAdmin({
            email: 'owner@example.com',
            displayName: 'Owner Final',
            passwordHash: 'scrypt-hash',
            claimTokenSha256: hashGood,
            nowIso: '2026-12-15T06:05:00.000Z',
          });
          assert.equal(admin.role, 'admin');
          assert.equal(await fresh.getActiveAdminClaimTokenByHash(hashGood, '2026-12-15T06:06:00.000Z'), null);

          await assert.rejects(
            fresh.claimInitialAdmin({
              email: 'second@example.com',
              displayName: 'Second',
              passwordHash: 'hash2',
              claimTokenSha256: hashGood,
              nowIso: '2026-12-15T06:07:00.000Z',
            }),
            (e) => e.code === 'already_claimed' && e.status === 409,
          );

          const auditRows = await fresh.listAudit({});
          const auditJson = JSON.stringify(auditRows);
          assert.doesNotMatch(auditJson, new RegExp(hash1));
          assert.doesNotMatch(auditJson, new RegExp(hash2));
          assert.doesNotMatch(auditJson, new RegExp(hashGood));
          assert.equal((await fresh.verifyAuditChain()).ok, true);
        } finally {
          await dispose(fresh);
        }
      });

      it('stores immutable form_versions, tracks copy provenance, pins guest_invites.form_version, and atomically replaces active forms', async () => {
        const admin = await repo.createUser({ email: 'ver-admin@example.com', displayName: 'Version Admin', role: 'admin' });
        const pdfV1 = Buffer.from('%PDF-1.4\n%v1\n');
        const pdfV2 = Buffer.from('%PDF-1.4\n%v2\n');
        const defV1 = {
          id: 'work-order',
          title: 'Work Order',
          version: 1,
          template: 'template.pdf',
          templateSha256: '1'.repeat(64),
          fields: [{ name: 'customer', label: 'Customer', type: 'input', widget: 'text', source: 'data' }],
        };
        const defV2Draft = {
          id: 'work-order-draft',
          title: 'Work Order Rev 2',
          version: 1,
          template: 'template.pdf',
          templateSha256: '2'.repeat(64),
          fields: [
            { name: 'customer', label: 'Customer', type: 'input', widget: 'text', source: 'data' },
            { name: 'notes', label: 'Notes', type: 'input', widget: 'text', source: 'data' },
          ],
        };

        await repo.saveVaultForm({
          id: 'work-order',
          title: 'Work Order',
          version: 1,
          templateSha256: '1'.repeat(64),
          origin: 'custom',
          category: 'Service',
          status: 'configured',
          active: true,
          definition: defV1,
          templatePdf: pdfV1,
        });
        const snap1 = await repo.upsertFormVersion({
          formId: 'work-order',
          version: 1,
          title: 'Work Order',
          category: 'Service',
          templateSha256: '1'.repeat(64),
          definition: defV1,
          templatePdf: pdfV1,
          status: 'active',
          publishedBy: admin.id,
        });
        assert.equal(snap1.version, 1);
        assert.equal(snap1.status, 'active');

        const inv1 = await repo.createGuestInvite({
          tokenSha256: 'a'.repeat(64),
          tokenPrefix: 'r4fg_vertest',
          formId: 'work-order',
          formVersion: 1,
          expiresAt: '2027-01-01T00:00:00.000Z',
          createdByUserId: admin.id,
        });
        assert.equal(inv1.formVersion, 1);

        const draft = await repo.copyFormToDraft({
          sourceFormId: 'work-order',
          sourceVersion: 1,
          draftId: 'work-order-draft',
          draftTitle: 'Work Order',
          category: 'Service',
          templateSha256: '2'.repeat(64),
          definition: defV2Draft,
          templatePdf: pdfV2,
          actorUserId: admin.id,
        });
        assert.equal(draft.copiedFromFormId, 'work-order');
        assert.equal(draft.copiedFromVersion, 1);
        assert.equal(draft.active, false);

        const nextDef = { ...defV2Draft, id: 'work-order', version: 2 };
        const replaced = await repo.publishReplaceForm({
          draftFormId: 'work-order-draft',
          targetFormId: 'work-order',
          nextVersion: 2,
          targetPreviousSnapshot: {
            version: 1,
            title: 'Work Order',
            category: 'Service',
            templateSha256: '1'.repeat(64),
            definition: defV1,
            templatePdf: pdfV1,
          },
          nextTitle: 'Work Order Rev 2',
          nextCategory: 'Service',
          nextTemplateSha256: '2'.repeat(64),
          nextDefinition: nextDef,
          nextTemplatePdf: pdfV2,
          actorUserId: admin.id,
          deleteDraft: true,
        });
        assert.equal(replaced.draftDeleted, true);
        assert.equal(replaced.form.version, 2);
        assert.equal(replaced.form.active, true);
        assert.equal(await repo.getVaultForm('work-order-draft'), null);

        const versions = await repo.listFormVersions('work-order');
        assert.equal(versions.length, 2);
        assert.equal(versions[0].version, 2);
        assert.equal(versions[0].status, 'active');
        assert.equal(versions[1].version, 1);
        assert.equal(versions[1].status, 'retired');

        const loadedV1 = await repo.getFormVersion('work-order', 1);
        assert.deepEqual(loadedV1.templatePdf, pdfV1);
        assert.equal(loadedV1.definition.fields.length, 1);
        assert.equal((await repo.verifyAuditChain()).ok, true);
      });
    });
  });
}
