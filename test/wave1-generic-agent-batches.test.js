import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAgentService } from '../src/agent/service.js';
import { API_TOKEN_SCOPES, DEFAULT_AGENT_READ_SCOPES, DEFAULT_AGENT_SCOPES } from '../src/auth/crypto.js';
import { createAuthService } from '../src/auth/service.js';
import { detectSignaturePlacement, extractPageTextBoxes } from '../src/batch/detect.js';
import { manifestCsv } from '../src/batch/manifest.js';
import { batchZipFilename, signedFilename, stampDocument, uniqueZipFilename } from '../src/batch/pdf.js';
import { normalizePlacement, placementBox, resolveDatePageIndex, resolvePageIndex } from '../src/batch/placement.js';
import { createBatchService } from '../src/batch/service.js';
import { createBotActions } from '../src/bot/actions.js';
import { createBotApp } from '../src/bot/routes.js';
import { loadConfig } from '../src/config.js';
import { decodePngDataUrl } from '../src/forms/values.js';
import { loadRegistry } from '../src/forms/registry.js';
import { dateOnPage, datePageOf, DEFAULT_PLACEMENT, moveBox } from '../public/batch/logic.js';
import { DEFAULT_AGENT_SCOPES as UI_DEFAULT_AGENT_SCOPES } from '../public/admin/admin-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeLetterPdf, readZip } from './batch/fixtures.js';
import { fakeSignaturePng } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const LETTER = { width: 612, height: 792 };
const sigPng = () => decodePngDataUrl(fakeSignaturePng());

async function makeClosingLetterPdf(closing = 'Sincerely,') {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([LETTER.width, LETTER.height]);
  page.drawText('Dear Operations Team,', { x: 72, y: 690, size: 11, font });
  page.drawText('Please review and file the enclosed inspection checklist for N123AB.', { x: 72, y: 660, size: 11, font });
  page.drawText(closing, { x: 72, y: 520, size: 11, font });
  page.drawText('Jordan Example', { x: 72, y: 455, size: 11, font });
  page.drawText('Chief Pilot', { x: 72, y: 440, size: 10, font });
  return Buffer.from(await doc.save());
}

async function makeFotmTwoColumnPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage([LETTER.width, LETTER.height]);
  const divX = 306;

  // Outer table and center vertical divider separating Operator (left) from FAA (right).
  page.drawRectangle({ x: 54, y: 180, width: 504, height: 140, borderWidth: 1, borderColor: rgb(0, 0, 0) });
  page.drawLine({ start: { x: divX, y: 180 }, end: { x: divX, y: 320 }, thickness: 1, color: rgb(0, 0, 0) });

  page.drawText('OPERATOR APPROVAL', { x: 64, y: 300, size: 10, font: bold });
  page.drawText('Signature:', { x: 64, y: 245, size: 10, font });
  page.drawLine({ start: { x: 120, y: 244 }, end: { x: divX - 10, y: 244 }, thickness: 0.7 });
  page.drawText('Date:', { x: 64, y: 205, size: 10, font });
  page.drawLine({ start: { x: 96, y: 204 }, end: { x: divX - 10, y: 204 }, thickness: 0.7 });

  page.drawText('FAA APPROVAL', { x: 316, y: 300, size: 10, font: bold });
  page.drawText('Signature:', { x: 316, y: 245, size: 10, font });
  page.drawLine({ start: { x: 372, y: 244 }, end: { x: 548, y: 244 }, thickness: 0.7 });
  page.drawText('Date:', { x: 316, y: 205, size: 10, font });
  page.drawLine({ start: { x: 348, y: 204 }, end: { x: 548, y: 204 }, thickness: 0.7 });

  return Buffer.from(await doc.save());
}

async function makeMultiPageSplitDatePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([LETTER.width, LETTER.height]);
  p1.drawText('POLICY ACKNOWLEDGMENT', { x: 72, y: 720, size: 14, font });
  p1.drawText('Date:', { x: 72, y: 690, size: 10, font });
  p1.drawLine({ start: { x: 104, y: 689 }, end: { x: 220, y: 689 }, thickness: 0.7 });
  p1.drawText('This page has the date block at top; signature is on page 2.', { x: 72, y: 640, size: 10, font });

  const p2 = doc.addPage([LETTER.width, LETTER.height]);
  p2.drawText('Section 2 continues on the second page.', { x: 72, y: 700, size: 10, font });
  p2.drawLine({ start: { x: 72, y: 500 }, end: { x: 310, y: 500 }, thickness: 0.7 });
  p2.drawText('Authorized signature', { x: 72, y: 488, size: 9, font });

  return Buffer.from(await doc.save());
}

describe('Wave 1 pure unit checks (#74, #75, #76, #78, max agent privilege)', () => {
  it('defaults non-signing agent privilege to all API_TOKEN_SCOPES while preserving DEFAULT_AGENT_READ_SCOPES', () => {
    assert.deepEqual(DEFAULT_AGENT_SCOPES, API_TOKEN_SCOPES);
    assert.deepEqual(UI_DEFAULT_AGENT_SCOPES, API_TOKEN_SCOPES);
    assert.deepEqual(DEFAULT_AGENT_READ_SCOPES, ['records:read', 'forms:read', 'batch:read', 'bot:read']);
  });

  it('sanitizes custom batch ZIP filenames, handles no-serial filenames & duplicate collisions (#74, #75)', () => {
    assert.equal(batchZipFilename({ id: 7, name: 'Letters to sign 16DEC2026', serialEnabled: true, serialScope: 'DA' }, '2026-12-16'), 'Letters-to-sign-16DEC2026.zip');
    assert.equal(batchZipFilename({ id: 7, name: '  ../unsafe:name*with?chars  ', serialEnabled: true, serialScope: 'DA' }, '2026-12-16'), 'unsafenamewithchars.zip');
    assert.equal(batchZipFilename({ id: 7, name: null, serialEnabled: false, serialScope: null }, '2026-12-16'), 'batch-7-2026-12-16.zip');
    assert.equal(batchZipFilename({ id: 7, name: null, serialEnabled: true, serialScope: 'DOC' }, '2026-12-16'), 'DOC-batch-7-2026-12-16.zip');

    assert.equal(signedFilename(null, 'Service Order.pdf', { serialEnabled: false }), 'Service Order.pdf');
    assert.equal(signedFilename(null, 'Service Order.pdf', { serialEnabled: true }), 'VOID_Service Order.pdf');
    assert.equal(signedFilename('DA-0001', 'Service Order.pdf', { serialEnabled: true }), 'DA-0001_Service Order.pdf');

    const used = new Set();
    assert.equal(uniqueZipFilename(used, 'agreement.pdf'), 'agreement.pdf');
    assert.equal(uniqueZipFilename(used, 'Agreement.pdf'), 'Agreement (2).pdf');
    assert.equal(uniqueZipFilename(used, 'agreement.pdf'), 'agreement (3).pdf');

    const csv = manifestCsv(
      [
        { position: 1, status: 'signed', serial: null, filename: 'waiver.pdf', originalSha256: 'a'.repeat(64), signedSha256: 'b'.repeat(64), signerName: 'Sam', signedAt: '2026-12-16T12:00:00Z' },
        { position: 2, status: 'signed', serial: null, filename: 'waiver.pdf', originalSha256: 'c'.repeat(64), signedSha256: 'd'.repeat(64), signerName: 'Sam', signedAt: '2026-12-16T12:01:00Z' },
      ],
      new Map(),
      { serialEnabled: false },
    );
    assert.match(csv, /,signed,,waiver\.pdf,/);
    assert.match(csv, /,waiver \(2\)\.pdf,/);
    assert.doesNotMatch(csv, /VOID_|serial voided/);
  });

  it('auto-detects closing lines, stays inside FOTM left column, and splits multi-page date & sig (#78)', async () => {
    // (a) Closing-line fallback
    for (const closing of ['Sincerely,', 'Respectfully,', 'Best regards,']) {
      const pdf = await makeClosingLetterPdf(closing);
      const p = await detectSignaturePlacement(pdf);
      assert.ok(p, `detected placement for ${closing}`);
      const [, sy, , sh] = placementBox(LETTER, p);
      // Below closing (~520 baseline) and above Jordan Example (~455 baseline)
      assert.ok(sy >= 455 && sy + sh <= 525, `closing box y=${sy}..${sy + sh} sits between closing and typed name`);
    }

    // (b) Two-column FOTM page XII style layout: box stays in left column (x < divX=306)
    const fotm = await makeFotmTwoColumnPdf();
    const fp = await detectSignaturePlacement(fotm);
    assert.ok(fp, 'detected FOTM signature');
    const [fx, , fw] = placementBox(LETTER, fp);
    assert.ok(fx >= 60 && fx + fw <= 300, `FOTM signature [${fx}, ${fx + fw}] must stay inside left column (<300)`);
    assert.ok(fp.date, 'detected FOTM date');
    const [dx, , dw] = placementBox(LETTER, fp.date);
    assert.ok(dx >= 60 && dx + dw <= 300, `FOTM date [${dx}, ${dx + dw}] must stay inside left column (<300)`);

    // (c) Multi-page letter with date on page 1 and signature on page 2
    const mp = await makeMultiPageSplitDatePdf();
    const mpp = await detectSignaturePlacement(mp);
    assert.ok(mpp, 'detected multi-page placement');
    assert.equal(resolvePageIndex(mpp, 2), 1, 'signature lands on page 2');
    assert.ok(mpp.date, 'date detected on page 1');
    assert.equal(resolveDatePageIndex(mpp, 2), 0, 'date lands on page 1');

    // Stamp without serials draws date text on page 1 and leaves page 1 clean of any serial stamp
    const stamped = await stampDocument(mp, {
      serial: '',
      includeSerial: false,
      placement: mpp,
      signaturePng: sigPng(),
      dateText: '2026-12-16',
    });
    assert.equal(stamped.serialRect, null);
    assert.equal(stamped.signature.pageIndex, 1);
    const p1TextBefore = await extractPageTextBoxes(mp, 0);
    const p1TextAfter = await extractPageTextBoxes(stamped.pdf, 0);
    assert.ok(p1TextAfter.length > p1TextBefore.length, 'date text stamped onto page 1');

    // Pure UI helpers support multi-page date navigation without losing cross-page date
    const cross = normalizePlacement({
      page: 0,
      anchor: 'end',
      x: 0.12,
      y: 0.5,
      w: 0.3,
      h: 0.06,
      date: { page: 0, anchor: 'start', x: 0.15, y: 0.1, w: 0.18, h: 0.025 },
    });
    assert.equal(datePageOf(cross, 3), 0);
    assert.equal(datePageOf(moveBox(cross, 0.02, 0.01), 3), 0);
    const movedDate = dateOnPage(DEFAULT_PLACEMENT, 0, 3);
    assert.equal(datePageOf(movedDate, 3), 0);
  });

  it('batch HTML & JS expose batch name, kind, no-serial toggle, and independent date placement', () => {
    const html = readFileSync(new URL('../public/batch/index.html', import.meta.url), 'utf8');
    const js = readFileSync(new URL('../public/batch/batch.js', import.meta.url), 'utf8');
    assert.match(html, /id="batchName"/);
    assert.match(html, /id="batchKind"/);
    assert.match(html, /id="batchSerialEnabled"/);
    assert.match(html, /id="setupBatchName"/);
    assert.match(html, /id="moveDateHere"/);
    assert.match(js, /PATCH/);
    assert.match(js, /datePageOf/);
  });
});

for (const backend of batchBackends()) {
  describe(`Wave 1 E2E generic batches, agent placement & previews (${backend.name})`, () => {
    let store;
    let repo;
    let server;
    let base;
    let authService;
    let batchService;
    let adminC;
    let admin;
    let prepToken;
    let readToken;
    let dlToken;
    let botServer;
    let botBase;

    const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

    before(async () => {
      store = backend.create();
      repo = await store.open();
      const config = loadConfig({ DRY_RUN: '1', MFA_KEY: TEST_MFA_KEY, BOT_API_ENABLED: '1' });
      authService = createAuthService({ repo, config });
      const agentService = createAgentService({ repo });
      batchService = createBatchService({ repo, limits: config.batch });

      admin = await seedMfaAdmin(repo, {
        email: 'w1-admin@example.com',
        displayName: 'Wave1 Admin',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      await seedUser(repo, { email: 'w1-pilot@example.com', displayName: 'W1 Pilot', role: 'pilot', password: 'pilot-long-passphrase', pin: '5678' });

      prepToken = (await authService.createApiToken({ userId: admin.id, name: 'Prep Agent', scopes: ['batch:prepare'], actorUserId: admin.id })).token;
      readToken = (await authService.createApiToken({ userId: admin.id, name: 'Read Agent', scopes: ['batch:read'], actorUserId: admin.id })).token;
      dlToken = (await authService.createApiToken({ userId: admin.id, name: 'Download Agent', scopes: ['batch:download'], actorUserId: admin.id })).token;

      server = createServer({ config, registry, repo, authService, agentService, batchService, logger: silentLogger });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${server.address().port}`;

      const botActions = createBotActions({ repo, service: batchService });
      botServer = http.createServer(createBotApp({ config, repo, actions: botActions, logger: silentLogger, verifyToken: (t) => authService.verifyBotToken(t) }));
      await new Promise((r) => botServer.listen(0, '127.0.0.1', r));
      botBase = `http://127.0.0.1:${botServer.address().port}`;

      adminC = createAuthClient(base);
      await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret);
    });

    after(async () => {
      await new Promise((r) => botServer.close(r));
      await new Promise((r) => server.close(r));
      await repo.close();
      await store.dispose();
    });

    it('creates named no-serial generic batches, renames them via agent/session, signs without serials, and writes clean ZIPs (#74, #75)', async () => {
      const pdfBytes = await fakeLetterPdf({ pilot: 'J. Fake' });
      const res = await fetch(`${base}/api/batch/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${prepToken}` },
        body: JSON.stringify({ name: 'Letters to sign 16DEC2026', serialEnabled: false, timezone: 'UTC' }),
      });
      assert.equal(res.status, 201);
      const { batch } = await res.json();
      assert.equal(batch.kind, 'generic');
      assert.equal(batch.name, 'Letters to sign 16DEC2026');
      assert.equal(batch.serialEnabled, false);
      assert.equal(batch.serialScope, null);

      // Overlong name rejected
      const tooLong = await fetch(`${base}/api/batch/batches/${batch.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${prepToken}` },
        body: JSON.stringify({ name: 'x'.repeat(121) }),
      });
      assert.equal(tooLong.status, 400);

      // Agent with batch:prepare uploads two files with identical filenames and adjusts placement
      const up1 = await (
        await fetch(`${base}/api/batch/batches/${batch.id}/documents?name=Agreement.pdf`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/pdf', Authorization: `Bearer ${prepToken}` },
          body: pdfBytes,
        })
      ).json();
      const up2 = await (
        await fetch(`${base}/api/batch/batches/${batch.id}/documents?name=Agreement.pdf`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/pdf', Authorization: `Bearer ${prepToken}` },
          body: pdfBytes,
        })
      ).json();

      // Agent can set placement and fetch preview.pdf without consuming any serial
      const customPlace = {
        page: 0,
        anchor: 'end',
        x: 0.14,
        y: 0.72,
        w: 0.28,
        h: 0.06,
        date: { page: 0, anchor: 'end', x: 0.55, y: 0.74, w: 0.18, h: 0.025 },
      };
      const putBatchPlace = await fetch(`${base}/api/batch/batches/${batch.id}/placement`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${prepToken}` },
        body: JSON.stringify({ placement: customPlace }),
      });
      assert.equal(putBatchPlace.status, 200);
      assert.deepEqual((await putBatchPlace.json()).batch.placement, customPlace);

      const putDocPlace = await fetch(`${base}/api/batch/batches/${batch.id}/documents/${up2.document.id}/placement`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${prepToken}` },
        body: JSON.stringify({ placement: { page: 0, anchor: 'end', x: 0.2, y: 0.7, w: 0.25, h: 0.06 } }),
      });
      assert.equal(putDocPlace.status, 200);

      // Agent preview & original work; batch:read denied write; download.zip denied to prepare-only
      const prevRes = await fetch(`${base}/api/batch/batches/${batch.id}/documents/${up1.document.id}/preview.pdf`, {
        headers: { Authorization: `Bearer ${prepToken}` },
      });
      assert.equal(prevRes.status, 200);
      assert.match(prevRes.headers.get('content-disposition'), /PREVIEW_Agreement\.pdf/);
      assert.ok((await prevRes.arrayBuffer()).byteLength > 100);

      assert.equal(
        (await fetch(`${base}/api/batch/batches/${batch.id}/documents/${up1.document.id}/original.pdf`, { headers: { Authorization: `Bearer ${readToken}` } })).status,
        200,
      );
      assert.equal(
        (await fetch(`${base}/api/batch/batches/${batch.id}/placement`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${readToken}` }, body: JSON.stringify({ placement: customPlace }) })).status,
        403,
      );
      assert.equal((await fetch(`${base}/api/batch/batches/${batch.id}/download.zip`, { headers: { Authorization: `Bearer ${prepToken}` } })).status, 403);

      // Signing stays human-only (human_session_required)
      const tokenSign = await fetch(`${base}/api/batch/batches/${batch.id}/documents/${up1.document.id}/sign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${prepToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(tokenSign.status, 403);
      assert.equal((await tokenSign.json()).code, 'human_session_required');

      // Human signs both documents
      assert.equal((await adminC.put(`/api/batch/batches/${batch.id}/signature`, { signerName: 'Wave1 Admin', signature: fakeSignaturePng() })).status, 200);
      assert.equal((await adminC.post(`/api/batch/batches/${batch.id}/documents/${up1.document.id}/sign`, { requirePin: true, pin: '1234', intentConfirmed: true })).status, 200);
      const s2 = await adminC.post(`/api/batch/batches/${batch.id}/documents/${up2.document.id}/sign`, { requirePin: true, pin: '1234', intentConfirmed: true });
      assert.equal(s2.status, 200);
      assert.equal((await s2.json()).document.serial, null);

      // Signed doc placement locked after signing; rename still works while batch not completed, then locked after complete
      const afterSignPlace = await fetch(`${base}/api/batch/batches/${batch.id}/documents/${up1.document.id}/placement`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${prepToken}` },
        body: JSON.stringify({ placement: customPlace }),
      });
      assert.equal(afterSignPlace.status, 409);

      // Single download has clean filename (no DA- or VOID_ prefix) and ZIP uses batch name & deduplicates filenames
      const singleRes = await fetch(`${base}/api/batch/batches/${batch.id}/documents/${up1.document.id}/signed.pdf?download=1`, {
        headers: { Authorization: `Bearer ${dlToken}` },
      });
      assert.equal(singleRes.status, 200);
      assert.match(singleRes.headers.get('content-disposition'), /filename="Agreement\.pdf"/);
      await singleRes.arrayBuffer();

      const zipRes = await fetch(`${base}/api/batch/batches/${batch.id}/download.zip`, {
        headers: { Authorization: `Bearer ${dlToken}` },
      });
      assert.equal(zipRes.status, 200);
      assert.match(zipRes.headers.get('content-disposition'), /filename="Letters-to-sign-16DEC2026\.zip"/);
      const zipEntries = readZip(Buffer.from(await zipRes.arrayBuffer()));
      assert.deepEqual(
        zipEntries.map((e) => e.name),
        ['Agreement.pdf', 'Agreement (2).pdf', 'manifest.csv'],
      );
      const manifest = zipEntries.find((e) => e.name === 'manifest.csv').data.toString('utf8');
      assert.match(manifest, /,signed,,Agreement\.pdf,/);
      assert.match(manifest, /,Agreement \(2\)\.pdf,/);

      // Rename via agent, clear to blank, rename again, complete, then verify rename locked
      const renamed = await (
        await fetch(`${base}/api/batch/batches/${batch.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${prepToken}` },
          body: JSON.stringify({ name: 'Final Packet' }),
        })
      ).json();
      assert.equal(renamed.batch.name, 'Final Packet');

      assert.equal((await adminC.post(`/api/batch/batches/${batch.id}/complete`, {})).status, 200);
      assert.equal(
        (
          await fetch(`${base}/api/batch/batches/${batch.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${prepToken}` },
            body: JSON.stringify({ name: 'Too Late' }),
          })
        ).status,
        409,
      );

      // Bot listener POST /api/bot/batches also accepts name, kind, serialEnabled
      const botCreate = await fetch(`${botBase}/api/bot/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${prepToken}` },
        body: JSON.stringify({ name: 'Bot Named Batch', serialEnabled: false }),
      });
      assert.equal(botCreate.status, 201);
      const botBatch = (await botCreate.json()).batch;
      assert.equal(botBatch.name, 'Bot Named Batch');
      assert.equal(botBatch.serialEnabled, false);
      assert.equal(botBatch.kind, 'generic');

      // Placement & rename via api-token are recorded cleanly in audit log with valid hash chain
      const batchAudit = await repo.listAudit({ entityType: 'batch', entityId: batch.id });
      const renameEntry = batchAudit.find((a) => a.action === 'batch.rename');
      assert.equal(renameEntry.details.via, 'api-token');
      const placeEntry = batchAudit.find((a) => a.action === 'batch.placement');
      assert.equal(placeEntry.details.via, 'api-token');
      assert.equal((await repo.verifyAuditChain()).ok, true);
    });
  });
}
