import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { sha256 } from '../src/storage/repository.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng } from './fixtures/values.js';
import { createAuthClient, hexText, loginAdminWithMfa, pageContent, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const text = (name, label, rect, extra = {}) => ({ name, label, type: 'input', widget: 'text', source: 'overlay', page: 0, rect, ...extra });
const check = (name, label, rect, extra = {}) => ({ name, label, type: 'input', widget: 'checkbox', source: 'overlay', page: 0, rect, ...extra });
const sig = (name, rect) => ({ name, label: name, type: 'input', widget: 'signature', source: 'overlay', page: 0, rect });

const serialStaged = {
  id: 'staged-serial',
  title: 'Staged Serial Demo',
  version: 1,
  template: 'template.pdf',
  retainPdf: true,
  email: { subject: 'Staged {tail} {serial}', body: 'Staged form for {tail}', filename: 'staged-{tail}.pdf' },
  serial: { scopeField: 'tail', prefix: '{tail:3} ', padding: 6, stamp: { page: 0, rect: [400, 740, 160, 30] } },
  fields: [
    text('tail', 'Tail', [50, 700, 100, 14], { required: true }),
    text('findings', 'Findings', [50, 670, 300, 14], { required: true }),
    sig('inspect_sig', [50, 620, 120, 30]),
    text('release_note', 'Release note', [50, 560, 300, 14], { required: true }),
    sig('release_sig', [50, 500, 120, 30]),
  ],
  stages: [
    { id: 'inspect', title: 'Inspection', fields: ['tail', 'findings', 'inspect_sig'], signature: 'inspect_sig', intent: 'I certify the inspection.', requirePin: true, deliver: true },
    {
      id: 'release',
      title: 'Release',
      fields: ['release_note', 'release_sig'],
      signature: 'release_sig',
      intent: 'I release this aircraft.',
      requirePin: true,
      roles: ['admin', 'mechanic'],
      allowSameSigner: false,
    },
  ],
};

const plainStaged = {
  id: 'staged-plain',
  title: 'Staged Plain Demo',
  version: 1,
  template: 'template.pdf',
  fields: [
    text('a', 'A', [50, 700, 100, 14], { required: true }),
    sig('a_sig', [50, 640, 120, 30]),
    text('b', 'B', [50, 600, 100, 14], { required: true }),
    sig('b_sig', [50, 540, 120, 30]),
  ],
  stages: [
    { id: 'one', title: 'One', fields: ['a', 'a_sig'], signature: 'a_sig' },
    { id: 'two', title: 'Two', fields: ['b', 'b_sig'], signature: 'b_sig' },
  ],
};

const skippableStaged = {
  id: 'staged-skippable',
  title: 'Staged Skippable Demo',
  version: 1,
  template: 'template.pdf',
  retainPdf: true,
  serial: { scopeField: 'tail', prefix: '{tail:3} ', padding: 6, stamp: { page: 0, rect: [400, 740, 160, 30] } },
  fields: [
    text('tail', 'Tail', [50, 700, 100, 14], { required: true }),
    sig('report_sig', [50, 660, 120, 24]),
    check('notDeferred', 'Not deferred', [50, 620, 12, 12]),
    text('melItem', 'MEL Item', [80, 620, 120, 14], { required: true }),
    sig('defer_sig', [50, 580, 120, 24]),
    text('picAck', 'PIC Ack', [50, 540, 120, 14], { required: true }),
    sig('pic_sig', [50, 500, 120, 24]),
    text('qaNote', 'QA Note', [50, 460, 120, 14], { required: true }),
    sig('qa_sig', [50, 420, 120, 24]),
    text('rtsNote', 'RTS Note', [50, 380, 120, 14], { required: true }),
    sig('rts_sig', [50, 340, 120, 24]),
  ],
  stages: [
    { id: 'report', title: 'Report', fields: ['tail', 'report_sig'], signature: 'report_sig', requirePin: true },
    {
      id: 'defer',
      title: 'Defer',
      fields: ['notDeferred', 'melItem', 'defer_sig'],
      signature: 'defer_sig',
      roles: ['mechanic', 'admin'],
      requirePin: true,
      skipIf: { field: 'notDeferred', equals: true },
    },
    {
      id: 'pic-accept',
      title: 'PIC Accept',
      fields: ['picAck', 'pic_sig'],
      signature: 'pic_sig',
      roles: ['pilot', 'admin'],
      skipIf: { field: 'notDeferred', equals: true },
    },
    {
      id: 'qa-check',
      title: 'QA Check',
      fields: ['qaNote', 'qa_sig'],
      signature: 'qa_sig',
      roles: ['admin'],
      skipIf: { field: 'notDeferred', equals: true },
    },
    { id: 'rts', title: 'Return to Service', fields: ['rtsNote', 'rts_sig'], signature: 'rts_sig', roles: ['mechanic', 'admin'], requirePin: true },
  ],
};

async function writeForms(dir) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([612, 792]);
  const template = Buffer.from(await doc.save());
  for (const def of [serialStaged, plainStaged, skippableStaged]) {
    mkdirSync(path.join(dir, def.id));
    writeFileSync(path.join(dir, def.id, 'template.pdf'), template);
    writeFileSync(path.join(dir, def.id, 'form.json'), JSON.stringify(def));
  }
}

for (const backend of batchBackends()) {
  describe(`multi-stage forms over HTTP (${backend.name})`, () => {
    let store;
    let repo;
    let server;
    let base;
    let outDir;
    let formsDir;
    let pilot;
    let mech;
    let admin;
    let pilotC;
    let mechC;
    let adminC;
    const SIG = fakeSignaturePng();
    let shared = {};

    before(async () => {
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-stages-out-'));
      formsDir = mkdtempSync(path.join(tmpdir(), 'r4f-stages-forms-'));
      await writeForms(formsDir);
      const registry = loadRegistry(formsDir);
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      const config = { ...loadConfig({ DRY_RUN: '1', MFA_KEY: TEST_MFA_KEY }), outDir };
      pilot = await seedUser(repo, { email: 'pilot@example.com', displayName: 'Line Pilot', role: 'pilot', password: 'pilot-long-passphrase', pin: '5678' });
      mech = await seedUser(repo, { email: 'mech@example.com', displayName: 'Line Mechanic', role: 'mechanic', password: 'mech-long-passphrase', pin: '2468' });
      admin = await seedMfaAdmin(repo, { email: 'admin@example.com', displayName: 'Chief Pilot', password: 'admin-long-passphrase', pin: '1234' });
      server = createServer({ config, registry, repo, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;
      pilotC = createAuthClient(base);
      mechC = createAuthClient(base);
      adminC = createAuthClient(base);
      assert.equal((await pilotC.login(pilot.email, 'pilot-long-passphrase')).status, 200);
      assert.equal((await mechC.login(mech.email, 'mech-long-passphrase')).status, 200);
      await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret);
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
      rmSync(outDir, { recursive: true, force: true });
      rmSync(formsDir, { recursive: true, force: true });
    });

    const F = '/api/forms/staged-serial';

    it('lists staged forms with their stage count and refuses the single-shot endpoints', async () => {
      const list = await (await pilotC.get('/api/forms')).json();
      assert.equal(list.forms.find((f) => f.id === 'staged-serial').stageCount, 2);
      assert.equal((await pilotC.post(`${F}/submit`, { values: {} })).status, 400);
      assert.equal((await pilotC.post(`${F}/render`, { values: {} })).status, 400);
    });

    it('saves a draft without consuming a serial, previews it as DRAFT, and rejects other stages\' fields', async () => {
      const res = await pilotC.post(`${F}/instances`, { values: { tail: 'N123AB' } });
      assert.equal(res.status, 201);
      const detail = await res.json();
      assert.equal(detail.instance.status, 'draft');
      assert.equal(detail.instance.serial, null);
      assert.deepEqual(detail.stages.map((s) => s.state), ['active', 'upcoming']);
      shared.draftId = detail.instance.id;
      assert.deepEqual(await repo.listSerials({ scope: 'N123AB' }), []);

      assert.equal((await pilotC.post(`${F}/instances`, { values: { release_note: 'early' } })).status, 400);
      const patched = await pilotC.patch(`${F}/instances/${shared.draftId}`, { values: { tail: 'N123AB', findings: 'No defects' } });
      assert.equal(patched.status, 200);
      assert.equal((await patched.json()).instance.data.findings, 'No defects');
      assert.equal((await pilotC.patch(`${F}/instances/${shared.draftId}`, { values: { release_note: 'nope' } })).status, 400);

      const preview = await pilotC.post(`${F}/instances/${shared.draftId}/render`, { values: { tail: 'N123AB', findings: 'No defects' } });
      assert.equal(preview.status, 200);
      const content = await pageContent(Buffer.from(await preview.arrayBuffer()));
      assert.ok(content.includes(hexText('DRAFT')));
      assert.ok(content.includes(hexText('No defects')));

      const open = await (await mechC.get('/api/instances')).json();
      assert.ok(open.instances.some((i) => i.id === shared.draftId && i.status === 'draft' && i.stageCount === 2));
    });

    it('lets only the creator (or an MFA admin) discard an unsigned draft', async () => {
      const made = await (await pilotC.post(`${F}/instances`, { values: { tail: 'N777ZZ' } })).json();
      const id = made.instance.id;
      assert.equal((await mechC.post(`${F}/instances/${id}/discard`, {})).status, 403);
      const gone = await pilotC.post(`${F}/instances/${id}/discard`, {});
      assert.equal(gone.status, 200);
      const body = await gone.json();
      assert.equal(body.instance.status, 'void');
      assert.equal(body.instance.voidedBy, pilot.id);
      assert.equal((await pilotC.patch(`${F}/instances/${id}`, { values: { tail: 'N777ZZ' } })).status, 409);
      assert.equal((await pilotC.post(`${F}/instances/${id}/discard`, {})).status, 409);
      assert.equal((await adminC.post(`${F}/instances/${shared.draftId}/render`, { values: {} })).status, 200);
    });

    it('signs stage 1: issues the serial once, locks stage 1, retains and delivers the stage PDF', async () => {
      const id = shared.draftId;
      const noPin = await mechC.post(`${F}/instances/${id}/stages/inspect/sign`, { values: { inspect_sig: SIG }, intentConfirmed: true });
      assert.equal(noPin.status, 400);
      const noIntent = await mechC.post(`${F}/instances/${id}/stages/inspect/sign`, { values: { inspect_sig: SIG }, pin: '2468' });
      assert.equal(noIntent.status, 400);
      assert.deepEqual(await repo.listSerials({ scope: 'N123AB' }), []);

      const res = await mechC.post(`${F}/instances/${id}/stages/inspect/sign`, {
        values: { inspect_sig: SIG },
        intentConfirmed: true,
        pin: '2468',
        to: 'ops@example.com',
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.serial, '3AB 000001');
      assert.equal(body.final, false);
      assert.equal(body.instance.status, 'in_progress');
      assert.equal(body.instance.currentStageId, 'release');
      assert.equal(body.stage.signerName, 'Line Mechanic');
      assert.equal(body.stage.signerUserId, mech.id);
      assert.equal(body.stages.length, 1);
      assert.equal(body.stageVerification.ok, true);
      assert.equal(body.delivered, true);
      assert.equal(body.dryRun, true);
      assert.equal(body.pdfSha256, sha256(Buffer.from(body.pdfBase64, 'base64')));
      shared.stage0 = body.stage;
      assert.equal((await repo.listSerials({ scope: 'N123AB' })).length, 1);
      assert.ok(readdirSync(outDir).length >= 1);

      const stagePdf = await repo.getSubmissionStagePdf(id, 0);
      assert.equal(sha256(stagePdf), body.stage.pdfSha256);
      assert.ok((await pageContent(stagePdf)).includes(hexText('3AB 000001')));
    });

    it('rejects edits to locked fields, re-signing, out-of-order stages, wrong roles and the same signer', async () => {
      const id = shared.draftId;
      const locked = await pilotC.patch(`${F}/instances/${id}`, { values: { tail: 'N999XX' } });
      assert.equal(locked.status, 409);
      assert.equal((await locked.json()).code, 'field_locked');
      const again = await mechC.post(`${F}/instances/${id}/stages/inspect/sign`, { values: { inspect_sig: SIG }, intentConfirmed: true, pin: '2468' });
      assert.equal(again.status, 409);
      const wrongRole = await pilotC.post(`${F}/instances/${id}/stages/release/sign`, {
        values: { release_note: 'ok', release_sig: SIG },
        intentConfirmed: true,
        pin: '5678',
      });
      assert.equal(wrongRole.status, 403);
      assert.equal((await wrongRole.json()).code, 'stage_role_forbidden');
      const sameSigner = await mechC.post(`${F}/instances/${id}/stages/release/sign`, {
        values: { release_note: 'ok', release_sig: SIG },
        intentConfirmed: true,
        pin: '2468',
      });
      assert.equal(sameSigner.status, 403);
      assert.equal((await sameSigner.json()).code, 'same_signer_forbidden');
      const skip = await adminC.post(`${F}/instances/${id}/stages/nope/sign`, {});
      assert.equal(skip.status, 409);
      assert.equal((await repo.listSerials({ scope: 'N123AB' })).length, 1);
    });

    it('previews stage 2 with the serial, saves progress, and signs the final stage with a linked chain', async () => {
      const id = shared.draftId;
      const preview = await adminC.post(`${F}/instances/${id}/render`, { values: { release_note: 'Released' } });
      assert.equal(preview.status, 200);
      const content = await pageContent(Buffer.from(await preview.arrayBuffer()));
      assert.ok(content.includes(hexText('3AB 000001')));
      assert.ok(content.includes(hexText('No defects')));
      assert.ok(content.includes(hexText('Released')));

      assert.equal((await adminC.patch(`${F}/instances/${id}`, { values: { release_note: 'Saved note' } })).status, 200);
      const detail = await (await adminC.get(`${F}/instances/${id}`)).json();
      assert.equal(detail.instance.data.release_note, 'Saved note');
      assert.deepEqual(detail.stages.map((s) => s.state), ['signed', 'active']);
      assert.match(detail.stages[0].signaturePng, /^data:image\/png;base64,/);

      const res = await adminC.post(`${F}/instances/${id}/stages/release/sign`, {
        values: { release_sig: SIG },
        intentConfirmed: true,
        pin: '1234',
        to: 'ops@example.com',
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.final, true);
      assert.equal(body.serial, '3AB 000001');
      assert.equal(body.instance.status, 'submitted');
      assert.equal(body.stages.length, 2);
      assert.equal(body.stages[1].prevHash, shared.stage0.stageHash);
      assert.equal(body.stageVerification.ok, true);
      assert.equal((await repo.listSerials({ scope: 'N123AB' })).length, 1);
      shared.finalPdfSha = body.pdfSha256;
      const finalContent = await pageContent(Buffer.from(body.pdfBase64, 'base64'));
      assert.ok(finalContent.includes(hexText('Saved note')));
      assert.ok(finalContent.includes(hexText('No defects')));

      assert.equal((await adminC.patch(`${F}/instances/${id}`, { values: { release_note: 'late' } })).status, 409);
      assert.equal((await adminC.post(`${F}/instances/${id}/render`, {})).status, 409);
    });

    it('exposes stages, per-stage PDFs and verification through /api/records', async () => {
      const id = shared.draftId;
      const rec = await (await pilotC.get(`/api/records/${id}`)).json();
      assert.equal(rec.record.stageCount, 2);
      assert.equal(rec.stages.length, 2);
      assert.equal(rec.stageVerification.ok, true);
      assert.equal(rec.record.pdfSha256, shared.finalPdfSha);

      for (const stage of rec.stages) {
        const res = await pilotC.get(`/api/records/${id}/stages/${stage.stageIndex}/pdf`);
        assert.equal(res.status, 200);
        assert.equal(sha256(Buffer.from(await res.arrayBuffer())), stage.pdfSha256);
        assert.equal(res.headers.get('x-pdf-sha256'), stage.pdfSha256);
      }
      assert.equal((await pilotC.get(`/api/records/${id}/stages/5/pdf`)).status, 404);
      const list = await (await pilotC.get('/api/records?status=in_progress')).json();
      assert.ok(!list.records.some((r) => r.id === id));
      assert.ok(rec.audit.some((a) => a.action === 'submission.stage_signed'));
    });

    it('voiding a serialized in-progress instance through its serial blocks further signing', async () => {
      const created = await mechC.post(`${F}/instances`, {
        values: { tail: 'N456CD', findings: 'Clean', inspect_sig: SIG },
        sign: true,
        intentConfirmed: true,
        pin: '2468',
      });
      assert.equal(created.status, 200);
      const body = await created.json();
      assert.equal(body.serial, '6CD 000001');
      assert.equal(body.instance.status, 'in_progress');
      const id = body.instance.id;

      const viaSubmission = await adminC.post(`/api/admin/submissions/${id}/void`, { reason: 'wrong aircraft' });
      assert.equal(viaSubmission.status, 409);
      assert.equal((await viaSubmission.json()).code, 'has_serial');

      const voided = await adminC.post('/api/admin/serials/void', { scope: 'N456CD', number: 1, reason: 'Wrong aircraft' });
      assert.equal(voided.status, 200);
      const rec = await repo.getSubmission(id);
      assert.equal(rec.status, 'void');
      assert.equal(rec.voidReason, 'Wrong aircraft');
      assert.equal(rec.voidedBy, admin.id);
      const blocked = await adminC.post(`${F}/instances/${id}/stages/release/sign`, {
        values: { release_note: 'x', release_sig: SIG },
        intentConfirmed: true,
        pin: '1234',
      }, { headers: { 'x-forwarded-for': '10.0.0.3' } });
      assert.equal(blocked.status, 409);
    });

    it('creates and signs an unserialized form in one shot, then voids it with a required reason', async () => {
      const P = '/api/forms/staged-plain';
      const otherIp = { headers: { 'x-forwarded-for': '10.0.0.2' } }; // sign calls are rate limited per IP
      const one = await pilotC.post(`${P}/instances`, { values: { a: 'alpha', a_sig: SIG }, sign: true }, otherIp);
      assert.equal(one.status, 200);
      const b1 = await one.json();
      assert.equal(b1.serial, null);
      assert.equal(b1.instance.status, 'in_progress');
      const id = b1.instance.id;
      const two = await mechC.post(`${P}/instances/${id}/stages/two/sign`, { values: { b: 'beta', b_sig: SIG } }, otherIp);
      assert.equal(two.status, 200);
      assert.equal((await two.json()).instance.status, 'submitted');

      assert.equal((await pilotC.post(`/api/admin/submissions/${id}/void`, { reason: 'x' })).status, 403);
      assert.equal((await adminC.post(`/api/admin/submissions/${id}/void`, {})).status, 400);
      const res = await adminC.post(`/api/admin/submissions/${id}/void`, { reason: 'Entered on the wrong form' });
      assert.equal(res.status, 200);
      const voided = (await res.json()).submission;
      assert.equal(voided.status, 'void');
      assert.equal(voided.voidReason, 'Entered on the wrong form');
      assert.equal((await adminC.post(`/api/admin/submissions/${id}/void`, { reason: 'again' })).status, 409);
    });

    it('supports elective skip + multi-stage auto-skip cascade with continuous hash chain and audit events', async () => {
      const S = '/api/forms/staged-skippable';
      const skipIp = { headers: { 'x-forwarded-for': '10.0.0.9' } };
      const created = await pilotC.post(
        `${S}/instances`,
        { values: { tail: 'N888SK', report_sig: SIG }, sign: true, pin: '5678' },
        skipIp,
      );
      assert.equal(created.status, 200);
      const id = (await created.json()).instance.id;

      // Cannot skip a stage that isn't active, or with wrong role, missing trigger, other fields filled, or missing PIN
      assert.equal((await pilotC.post(`${S}/instances/${id}/stages/pic-accept/skip`, { values: {} }, skipIp)).status, 409);
      assert.equal((await pilotC.post(`${S}/instances/${id}/stages/defer/skip`, { values: { notDeferred: true }, pin: '5678' }, skipIp)).status, 403);
      assert.equal((await mechC.post(`${S}/instances/${id}/stages/defer/skip`, { values: { notDeferred: false }, pin: '2468' }, skipIp)).status, 400);
      const halfFilled = await mechC.post(
        `${S}/instances/${id}/stages/defer/skip`,
        { values: { notDeferred: true, melItem: '34-41-01' }, pin: '2468' },
        skipIp,
      );
      assert.equal(halfFilled.status, 400);
      assert.match((await halfFilled.json()).error, /must be empty to skip/);
      assert.equal((await mechC.post(`${S}/instances/${id}/stages/defer/skip`, { values: { notDeferred: true } }, skipIp)).status, 400);

      // Elective skip on stage 1 (defer) cascades auto-skip across stages 2 (pic-accept) and 3 (qa-check)
      const skipped = await mechC.post(
        `${S}/instances/${id}/stages/defer/skip`,
        { values: { notDeferred: true }, pin: '2468' },
        skipIp,
      );
      assert.equal(skipped.status, 200);
      const sb = await skipped.json();
      assert.equal(sb.stage.kind, 'skipped');
      assert.equal(sb.stage.signerUserId, mech.id);
      assert.equal(sb.stage.signerName, 'Line Mechanic');
      assert.equal(sb.stage.signatureSha256, null);
      assert.equal(sb.autoSkipped.length, 2);
      assert.deepEqual(sb.autoSkipped.map((a) => a.stageId), ['pic-accept', 'qa-check']);
      assert.equal(sb.autoSkipped[0].signerUserId, null);
      assert.equal(sb.autoSkipped[0].signerName, 'system (skipIf: notDeferred=true)');
      assert.equal(sb.instance.currentStageIndex, 4);
      assert.equal(sb.instance.currentStageId, 'rts');
      assert.equal(sb.stageVerification.ok, true);

      const detail = await (await mechC.get(`${S}/instances/${id}`)).json();
      assert.deepEqual(detail.stages.map((s) => s.state), ['signed', 'skipped', 'skipped', 'skipped', 'active']);
      assert.equal(detail.stages[1].signaturePng, null);

      const finished = await mechC.post(
        `${S}/instances/${id}/stages/rts/sign`,
        { values: { rtsNote: 'Replaced sensor per AMM', rts_sig: SIG }, pin: '2468' },
        skipIp,
      );
      assert.equal(finished.status, 200);
      const fb = await finished.json();
      assert.equal(fb.final, true);
      assert.equal(fb.stages.length, 5);
      assert.equal(fb.stageVerification.ok, true);

      const rec = await (await pilotC.get(`/api/records/${id}`)).json();
      assert.equal(rec.stageVerification.ok, true);
      assert.ok(rec.audit.some((a) => a.action === 'form.stage_skip'));
      assert.equal(rec.audit.filter((a) => a.action === 'form.stage_autoskip').length, 2);
      // Skipped stage PDFs are retained and hash-verified, with trigger checkbox drawn
      const skipPdfRes = await pilotC.get(`/api/records/${id}/stages/1/pdf`);
      assert.equal(skipPdfRes.status, 200);
      const skipPdfContent = await pageContent(Buffer.from(await skipPdfRes.arrayBuffer()));
      assert.ok(skipPdfContent.includes(hexText('X')));
    });

    it('verifies stage chains globally and reports tampering from /api/audit/verify', async () => {
      const ok = await (await adminC.get('/api/audit/verify')).json();
      assert.equal(ok.ok, true);
      assert.equal(ok.stageChains.ok, true);
      assert.ok(ok.stageChains.checkedStages >= 5);
      assert.ok('headHash' in ok && 'chained' in ok);

      if (repo.dialect === 'postgres') {
        await repo._raw('ALTER TABLE submission_signatures DISABLE TRIGGER submission_signatures_no_update');
        await repo._raw(`UPDATE submission_signatures SET stage_data = '{"tail":"N000ZZ"}'::jsonb WHERE submission_id = $1 AND stage_index = 0`, [shared.draftId]);
      } else {
        await repo._raw('DROP TRIGGER submission_signatures_no_update');
        await repo._raw(`UPDATE submission_signatures SET stage_data = '{"tail":"N000ZZ"}' WHERE submission_id = ? AND stage_index = 0`, [shared.draftId]);
      }
      const bad = await (await adminC.get('/api/audit/verify')).json();
      assert.equal(bad.ok, false);
      assert.equal(bad.stageChains.ok, false);
      assert.equal(bad.stageChains.brokenAt.submissionId, shared.draftId);
      assert.equal(bad.stageChains.brokenAt.reason, 'fields_hash_mismatch');
      const rec = await (await pilotC.get(`/api/records/${shared.draftId}`)).json();
      assert.equal(rec.stageVerification.ok, false);
    });
  });
}
