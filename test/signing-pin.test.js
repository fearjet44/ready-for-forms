import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PDFDocument, PDFName } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { BATCH_SIGNING_INTENT, createBatchService } from '../src/batch/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry, validateFormDefinition } from '../src/forms/registry.js';
import { batchBackends } from './batch/backends.js';
import { fakeLetterPdf } from './batch/fixtures.js';
import { cdcValues, fakeSignaturePng, form1Values } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);
const LAST_PAGE_BOX = { page: 0, anchor: 'end', x: 0.12, y: 0.74, w: 0.3, h: 0.07 };
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

async function fillablePdf() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();
  const text = form.createTextField('pilot_name');
  text.setText('A. Testpilot');
  text.addToPage(page, { x: 72, y: 700, width: 180, height: 24 });
  const check = form.createCheckBox('ack');
  check.check();
  check.addToPage(page, { x: 72, y: 660, width: 16, height: 16 });
  return Buffer.from(await doc.save());
}

for (const backend of batchBackends()) {
  describe(`signing PIN, intent binding & PDF flattening (${backend.name})`, () => {
    let store;
    let repo;
    let authService;
    let batchService;
    let server;
    let base;
    let nowMs;
    let admin;
    let pilot;
    let noPinPilot;

    const clock = () => new Date(nowMs);

    before(async () => {
      nowMs = Date.UTC(2026, 11, 4, 18, 0, 0);
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      const config = loadConfig({ PIN_MAX_ATTEMPTS: '5', PIN_LOCKOUT_MINUTES: '15', BATCH_PIN_MINUTES: '60', MFA_KEY: TEST_MFA_KEY });
      authService = createAuthService({ repo, config, clock });
      batchService = createBatchService({ repo, limits: config.batch, clock });
      admin = await seedMfaAdmin(repo, { email: 'chief@example.com', displayName: 'Chief Pilot', password: 'admin-long-passphrase', pin: '4321' });
      pilot = await seedUser(repo, { email: 'pilot@example.com', displayName: 'Alex Testpilot', role: 'pilot', password: 'pilot-long-passphrase', pin: '1234' });
      noPinPilot = await seedUser(repo, { email: 'nopin@example.com', displayName: 'NoPin Crew', role: 'pilot', password: 'nopin-long-passphrase' });
      server = createServer({ config, registry, repo, authService, batchService, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
    });

    it('self-service POST /api/auth/pin validates password & 4-8 digit PIN, clears sitting PIN, and never logs PIN in audit', async () => {
      const c = createAuthClient(base);
      assert.equal((await c.login(noPinPilot.email, 'nopin-long-passphrase')).status, 200);
      assert.equal((await (await c.get('/api/auth/me')).json()).user.hasPin, false);

      assert.equal((await c.post('/api/auth/pin', { currentPassword: 'wrong', pin: '5678' })).status, 401);
      assert.equal((await c.post('/api/auth/pin', { currentPassword: 'nopin-long-passphrase', pin: '12ab' })).status, 400);
      assert.equal((await c.post('/api/auth/pin', { currentPassword: 'nopin-long-passphrase', pin: '123' })).status, 400);

      const setRes = await c.post('/api/auth/pin', { currentPassword: 'nopin-long-passphrase', pin: '567890' });
      assert.equal(setRes.status, 200);
      assert.equal((await setRes.json()).user.hasPin, true);

      assert.equal((await c.post('/api/auth/verify-batch-pin', { pin: '567890', intentConfirmed: true })).status, 200);
      assert.equal((await (await c.get('/api/auth/me')).json()).batchPinVerified, true);

      const changeRes = await c.post('/api/auth/pin', { currentPassword: 'nopin-long-passphrase', pin: '2468' });
      assert.equal(changeRes.status, 200);
      assert.equal((await (await c.get('/api/auth/me')).json()).batchPinVerified, false);

      const audit = await repo.listAudit({ entityType: 'user', entityId: noPinPilot.id });
      const actions = audit.map((a) => a.action);
      assert.ok(actions.includes('user.pin_set'));
      assert.ok(actions.includes('user.pin_change'));
      const auditPayload = JSON.stringify(
        audit.map(({ id: _id, occurredAt: _occurredAt, prevHash: _prevHash, entryHash: _entryHash, ...payload }) => payload),
      );
      assert.doesNotMatch(auditPayload, /567890|2468/);
    });

    it('Form 1 requires PIN + intent on submit, persists signer attribution, and skips PIN on preview', async () => {
      const fresh = await seedUser(repo, { email: 'unset@example.com', displayName: 'Unset Crew', role: 'pilot', password: 'unset-long-passphrase' });
      const cUnset = createAuthClient(base);
      assert.equal((await cUnset.login(fresh.email, 'unset-long-passphrase')).status, 200);
      const rUnset = await cUnset.post('/api/forms/tech-log-form1/submit', {
        values: form1Values(),
        pin: '1234',
        intentConfirmed: true,
        headers: { 'X-Forwarded-For': '10.0.1.1' },
      });
      assert.equal(rUnset.status, 403);
      assert.equal((await rUnset.json()).code, 'pin_not_set');

      const c = createAuthClient(base);
      assert.equal((await c.login(pilot.email, 'pilot-long-passphrase')).status, 200);

      // Preview stays PIN-free
      assert.equal((await c.post('/api/forms/tech-log-form1/render', { values: form1Values() })).status, 200);

      // Missing intent -> 400
      const noIntent = await c.post('/api/forms/tech-log-form1/submit', {
        values: form1Values(),
        pin: '1234',
        headers: { 'X-Forwarded-For': '10.0.1.2' },
      });
      assert.equal(noIntent.status, 400);

      // Blank PIN -> 400 without burning an attempt
      const blankPin = await c.post('/api/forms/tech-log-form1/submit', {
        values: form1Values(),
        intentConfirmed: true,
        headers: { 'X-Forwarded-For': '10.0.1.3' },
      });
      assert.equal(blankPin.status, 400);
      assert.equal((await blankPin.json()).code, 'pin_required');
      assert.equal((await repo.getUserAuth(pilot.id)).pinFailedAttempts, 0);

      // Wrong PIN -> 401 with remaining count
      const badPin = await c.post('/api/forms/tech-log-form1/submit', {
        values: form1Values(),
        pin: '9999',
        intentConfirmed: true,
        headers: { 'X-Forwarded-For': '10.0.1.4' },
      });
      assert.equal(badPin.status, 401);
      const badBody = await badPin.json();
      assert.equal(badBody.code, 'invalid_pin');
      assert.equal(badBody.attemptsRemaining, 4);

      // Valid PIN + intent -> 200 with attribution, flattened PDF, and no serial burned during previous failures
      const beforeSerials = (await repo.listSerials({ scope: 'N123AB' })).length;
      const ok = await c.post('/api/forms/tech-log-form1/submit', {
        values: form1Values(),
        pin: '1234',
        intentConfirmed: true,
        headers: { 'X-Forwarded-For': '10.0.1.5' },
      });
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.signerName, 'Alex Testpilot');
      assert.match(body.signedAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.match(body.signatureSha256, /^[0-9a-f]{64}$/);
      assert.equal((await repo.listSerials({ scope: 'N123AB' })).length, beforeSerials + 1);

      const sub = await repo.getSubmission(body.submissionId);
      assert.equal(sub.signerName, 'Alex Testpilot');
      assert.equal(sub.signatureIntent, registry.get('tech-log-form1').def.signing.intent);
      assert.equal(sub.signatureSha256, body.signatureSha256);
      assert.equal((await repo.getUserAuth(pilot.id)).pinFailedAttempts, 0);

      // Flattened PDF has no /AcroForm
      const pdfBytes = Buffer.from(body.pdfBase64, 'base64');
      const doc = await PDFDocument.load(pdfBytes);
      assert.equal(doc.catalog.get(PDFName.of('AcroForm')), undefined);
      assert.doesNotMatch(pdfBytes.toString('latin1'), /\/AcroForm/);

      const subAudit = await repo.listAudit({ entityType: 'submission', entityId: body.submissionId });
      assert.equal(subAudit[0].details.signerName, 'Alex Testpilot');
      assert.equal(subAudit[0].details.signatureIntent, sub.signatureIntent);
    });

    it('CDC Attachment A remains PIN-free, intent-free, and PII-free', async () => {
      const fresh = await seedUser(repo, { email: 'cdccrew@example.com', displayName: 'CDC Crew', role: 'pilot', password: 'cdc-long-passphrase' });
      const c = createAuthClient(base);
      assert.equal((await c.login(fresh.email, 'cdc-long-passphrase')).status, 200);
      const res = await c.post('/api/forms/cdc-attachment-a/submit', {
        values: cdcValues(),
        to: '',
        headers: { 'X-Forwarded-For': '10.0.2.1' },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      const sub = await repo.getSubmission(body.submissionId);
      assert.deepEqual([sub.signerName, sub.signedAt, sub.signatureIntent, sub.signatureSha256], [null, null, null, null]);
      assert.deepEqual(sub.data, {});
    });

    it('enforces 5-attempt PIN lockout, 15m auto-unlock, and admin unlock/reset controls', async () => {
      const victim = await seedUser(repo, { email: 'lockvictim@example.com', displayName: 'Victim', role: 'pilot', password: 'victim-long-passphrase', pin: '1357' });
      const c = createAuthClient(base);
      const cAdmin = createAuthClient(base);
      assert.equal((await c.login(victim.email, 'victim-long-passphrase')).status, 200);
      await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);

      // Unlock batch sitting first; lockout must clear it
      assert.equal((await c.post('/api/auth/verify-batch-pin', { pin: '1357', intentConfirmed: true })).status, 200);
      assert.equal((await (await c.get('/api/auth/me')).json()).batchPinVerified, true);

      for (let i = 0; i < 4; i++) {
        const fail = await c.post('/api/auth/verify-batch-pin', { pin: '0000', intentConfirmed: true });
        assert.equal(fail.status, 401);
        assert.equal((await fail.json()).attemptsRemaining, 4 - i);
      }
      const fifth = await c.post('/api/auth/verify-batch-pin', { pin: '0000', intentConfirmed: true });
      assert.equal(fifth.status, 423);
      assert.equal((await fifth.json()).code, 'pin_locked');
      assert.equal((await (await c.get('/api/auth/me')).json()).batchPinVerified, false);

      // Even correct PIN is blocked while locked
      const blocked = await c.post('/api/auth/verify-batch-pin', { pin: '1357', intentConfirmed: true });
      assert.equal(blocked.status, 423);

      // Non-admin cannot unlock or reset
      assert.equal((await c.post(`/api/admin/users/${victim.id}/unlock-pin`, {})).status, 403);
      assert.equal((await c.post(`/api/admin/users/${victim.id}/reset-pin`, { pin: '9999' })).status, 403);

      // Advance 16 minutes -> unlocked automatically
      nowMs += 16 * 60_000;
      const autoOk = await c.post('/api/auth/verify-batch-pin', { pin: '1357', intentConfirmed: true });
      assert.equal(autoOk.status, 200);

      // Lock again, then admin unlocks early
      for (let i = 0; i < 5; i++) await c.post('/api/auth/verify-batch-pin', { pin: '0000', intentConfirmed: true });
      assert.equal((await c.post('/api/auth/verify-batch-pin', { pin: '1357', intentConfirmed: true })).status, 423);
      assert.equal((await cAdmin.post(`/api/admin/users/${victim.id}/unlock-pin`, {})).status, 200);
      assert.equal((await c.post('/api/auth/verify-batch-pin', { pin: '1357', intentConfirmed: true })).status, 200);

      // Admin resets PIN to new value and clears sitting PIN
      assert.equal((await cAdmin.post(`/api/admin/users/${victim.id}/reset-pin`, { pin: '7777' })).status, 200);
      assert.equal((await (await c.get('/api/auth/me')).json()).batchPinVerified, false);
      assert.equal((await c.post('/api/auth/verify-batch-pin', { pin: '1357', intentConfirmed: true })).status, 401);
      assert.equal((await c.post('/api/auth/verify-batch-pin', { pin: '7777', intentConfirmed: true })).status, 200);

      // Admin clears PIN (empty string)
      const cleared = await cAdmin.post(`/api/admin/users/${victim.id}/reset-pin`, { pin: '' });
      assert.equal(cleared.status, 200);
      assert.equal((await cleared.json()).user.hasPin, false);
    });

    it('enforces batch sitting PIN, expiry, per-letter mode, and flattens fillable batch PDFs', async () => {
      const c = createAuthClient(base);
      assert.equal((await c.login(pilot.email, 'pilot-long-passphrase')).status, 200);
      const { batch } = await (await c.post('/api/batch/batches', { timezone: 'UTC' })).json();
      const pdfBytes = await fillablePdf();
      const doc1 = (
        await (
          await c.req('POST', `/api/batch/batches/${batch.id}/documents?name=Fillable1.pdf`, {
            body: pdfBytes,
            headers: { 'Content-Type': 'application/pdf' },
          })
        ).json()
      ).document;
      const doc2 = (
        await (
          await c.req('POST', `/api/batch/batches/${batch.id}/documents?name=Letter2.pdf`, {
            body: await fakeLetterPdf({ pilot: 'B. Samplecopilot' }),
            headers: { 'Content-Type': 'application/pdf' },
          })
        ).json()
      ).document;
      const doc3 = (
        await (
          await c.req('POST', `/api/batch/batches/${batch.id}/documents?name=Letter3.pdf`, {
            body: await fakeLetterPdf({ pilot: 'C. Fakeaviator' }),
            headers: { 'Content-Type': 'application/pdf' },
          })
        ).json()
      ).document;
      assert.equal((await c.put(`/api/batch/batches/${batch.id}/signature`, { signerName: 'Alex Testpilot', signature: fakeSignaturePng() })).status, 200);
      assert.equal((await c.put(`/api/batch/batches/${batch.id}/placement`, { placement: LAST_PAGE_BOX })).status, 200);

      // Unverified sitting cannot sign and burns no serial
      const beforeDa = (await repo.listSerials({ scope: 'DA' })).length;
      const unverified = await c.post(`/api/batch/batches/${batch.id}/documents/${doc1.id}/sign`, {});
      assert.equal(unverified.status, 403);
      assert.equal((await unverified.json()).code, 'pin_required');
      assert.equal((await repo.listSerials({ scope: 'DA' })).length, beforeDa);

      // Sitting unlock requires intentConfirmed: true
      assert.equal((await c.post('/api/auth/verify-batch-pin', { pin: '1234', intentConfirmed: false })).status, 400);
      assert.equal((await c.post('/api/auth/verify-batch-pin', { pin: '1234', intentConfirmed: true })).status, 200);

      // Sign doc1 (fillable PDF -> must be flattened with no /AcroForm and valid signedSha256)
      const s1 = await c.post(`/api/batch/batches/${batch.id}/documents/${doc1.id}/sign`, {});
      assert.equal(s1.status, 200);
      const d1Signed = (await s1.json()).document;
      assert.equal(d1Signed.signatureIntent, BATCH_SIGNING_INTENT);
      const storedPdf = await repo.getBatchDocumentPdf(doc1.id, 'signed');
      assert.equal(sha256(storedPdf), d1Signed.signedSha256);
      const parsed = await PDFDocument.load(storedPdf);
      assert.equal(parsed.catalog.get(PDFName.of('AcroForm')), undefined);
      const annots = parsed.getPage(0).node.Annots();
      for (let i = 0; i < (annots?.size() ?? 0); i++) assert.ok(parsed.context.lookup(annots.get(i)));

      // Even while sitting is valid, requirePin: true enforces per-letter PIN
      assert.equal((await c.post(`/api/batch/batches/${batch.id}/documents/${doc2.id}/sign`, { requirePin: true, pin: '9999', intentConfirmed: true })).status, 401);
      assert.equal((await c.post(`/api/batch/batches/${batch.id}/documents/${doc2.id}/sign`, { requirePin: true, pin: '1234', intentConfirmed: true })).status, 200);

      // Sitting idle expiry (61 min later) forces re-PIN
      nowMs += 61 * 60_000;
      assert.equal((await c.post(`/api/batch/batches/${batch.id}/documents/${doc3.id}/sign`, {})).status, 403);
      assert.equal((await c.post('/api/auth/verify-batch-pin', { pin: '1234', intentConfirmed: true })).status, 200);
      assert.equal((await c.post(`/api/batch/batches/${batch.id}/documents/${doc3.id}/sign`, {})).status, 200);

      // Valid Bearer tokens still cannot bypass human PIN or sign endpoints (403)
      const cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);
      const { token: apiTok } = await (
        await cAdmin.post('/api/admin/tokens', { userId: pilot.id, name: 'Batch Prepare', scopes: ['batch:prepare'] })
      ).json();
      assert.equal((await c.post('/api/auth/pin', { currentPassword: 'pilot-long-passphrase', pin: '1234' }, { bearer: apiTok })).status, 403);
      assert.equal((await c.post('/api/auth/verify-batch-pin', { pin: '1234', intentConfirmed: true }, { bearer: apiTok })).status, 403);
      assert.equal((await c.post(`/api/batch/batches/${batch.id}/documents/${doc3.id}/sign`, {}, { bearer: apiTok })).status, 403);
      assert.equal((await c.post('/api/forms/tech-log-form1/submit', { values: form1Values(), pin: '1234', intentConfirmed: true }, { bearer: apiTok })).status, 403);
    });

    it('registry validates signing.intent, signing.requirePin, and retainPdf', () => {
      const baseDef = { id: 'x', title: 'X', template: 't.pdf', fields: [{ name: 'sig', type: 'input', widget: 'signature', source: 'data' }] };
      assert.throws(() => validateFormDefinition({ ...baseDef, signing: { field: 'sig', intent: '   ' } }), /signing\.intent/);
      assert.throws(() => validateFormDefinition({ ...baseDef, signing: { field: 'sig', requirePin: 'yes' } }), /signing\.requirePin/);
      assert.throws(() => validateFormDefinition({ ...baseDef, retainPdf: 'yes' }), /retainPdf/);
    });
  });
}
