import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { createServer } from '../../src/app.js';
import { BATCH_SIGNING_INTENT, createBatchService } from '../../src/batch/service.js';
import { signedDate, stampDocument } from '../../src/batch/pdf.js';
import { placementBox } from '../../src/batch/placement.js';
import { loadConfig } from '../../src/config.js';
import { loadRegistry } from '../../src/forms/registry.js';
import { fakeSignaturePng, form1Values } from '../fixtures/values.js';
import { hexText, imageCount, pageContent, seedUser, silentLogger } from '../helpers.js';
import { batchBackends } from './backends.js';
import { FAKE_PILOTS, fakeDocx, fakeLetterPdf, imageDraws, parseCsv, readZip } from './fixtures.js';

const registry = loadRegistry(new URL('../../forms/', import.meta.url).pathname);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const LAST_PAGE_BOX = { page: 0, anchor: 'end', x: 0.12, y: 0.74, w: 0.3, h: 0.07 };
const CREW_EMAIL = 'pilot@example.com';
const CREW_PASSWORD = 'long-test-passphrase';

async function startServer(repo, { env = {}, stamp, clock } = {}) {
  const config = { ...loadConfig({ BATCH_MAX_FILES: '8', BATCH_MAX_FILE_MB: '0.25', ...env }), outDir: mkdtempSync(path.join(tmpdir(), 'r4f-out-')) };
  const batchService = createBatchService({ repo, limits: config.batch, stamp, clock, waitMs: 5000 });
  const server = createServer({ config, registry, repo, logger: silentLogger, batchService });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** A browser-like client: keeps the session cookie and sends the CSRF header on writes. */
function client(base) {
  let cookie = '';
  const req = async (method, p, { json, body, headers = {} } = {}) => {
    const h = { ...(method === 'GET' ? {} : { 'X-R4F-CSRF': '1' }), ...headers };
    if (cookie) h.Cookie = cookie;
    if (json !== undefined) {
      h['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    const res = await fetch(base + p, { method, headers: h, body });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  };
  const b = (id) => `/api/batch/batches/${id}`;
  return {
    req,
    unlock: (email = CREW_EMAIL, password = CREW_PASSWORD) => req('POST', '/api/auth/login', { json: { email, password } }),
    verifyPin: (pin = '1234', intentConfirmed = true) => req('POST', '/api/auth/verify-batch-pin', { json: { pin, intentConfirmed } }),
    newBatch: async () => (await (await req('POST', '/api/batch/batches', { json: { timezone: 'America/New_York' } })).json()).batch,
    upload: (id, name, bytes) => req('POST', `${b(id)}/documents?name=${encodeURIComponent(name)}`, { body: bytes, headers: { 'Content-Type': 'application/pdf' } }),
    batch: async (id) => (await req('GET', b(id))).json(),
    signature: (id, extra = {}) => req('PUT', `${b(id)}/signature`, { json: { signerName: 'A. Testpilot', signature: fakeSignaturePng(), ...extra } }),
    place: (id, placement = LAST_PAGE_BOX) => req('PUT', `${b(id)}/placement`, { json: { placement } }),
    placeDoc: (id, docId, placement) => req('PUT', `${b(id)}/documents/${docId}/placement`, { json: { placement } }),
    skip: (id, docId) => req('POST', `${b(id)}/documents/${docId}/skip`),
    sign: (id, docId, json = {}) => req('POST', `${b(id)}/documents/${docId}/sign`, { json }),
    get: (p) => req('GET', p),
  };
}

/** Upload letters for fake pilots into a new batch with the signature and batch placement set. */
async function readyBatch(c, letters) {
  const batch = await c.newBatch();
  const docs = [];
  for (const [i, opts] of letters.entries()) {
    const res = await c.upload(batch.id, `Duty Assignment - ${FAKE_PILOTS[i % FAKE_PILOTS.length]}.pdf`, await fakeLetterPdf({ pilot: FAKE_PILOTS[i % FAKE_PILOTS.length], ...opts }));
    assert.equal(res.status, 201, await res.clone().text());
    docs.push((await res.json()).document);
  }
  assert.equal((await c.signature(batch.id)).status, 200);
  assert.equal((await c.place(batch.id)).status, 200);
  return { batch, docs };
}

for (const backend of batchBackends()) {
  describe(`batch signing over HTTP (${backend.name})`, () => {
    let store;
    let repo;
    let s;
    let c;

    before(async () => {
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      await seedUser(repo, { email: CREW_EMAIL, displayName: 'A. Testpilot', role: 'pilot', password: CREW_PASSWORD, pin: '1234' });
      s = await startServer(repo);
      c = client(s.base);
      assert.equal((await c.unlock()).status, 200);
      assert.equal((await c.verifyPin()).status, 200);
    });
    after(async () => {
      await s.close();
      await repo.close();
      await store.dispose();
    });

    describe('access gate', () => {
      it('is closed without a session, and needs the CSRF header on writes', async () => {
        const anon = client(s.base);
        const sess = await (await anon.get('/api/batch/session')).json();
        assert.deepEqual(sess, {
          enabled: true,
          unlocked: false,
          user: null,
          batchPinVerified: false,
          signingIntent: BATCH_SIGNING_INTENT,
          limits: { maxFiles: 8, maxFileBytes: 262_144, maxTotalBytes: 52_428_800 },
        });
        const locked = await anon.get('/api/batch/batches');
        assert.equal(locked.status, 401);
        assert.equal((await locked.json()).locked, true);
        const noHeader = await fetch(`${s.base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: CREW_EMAIL, password: CREW_PASSWORD }),
        });
        assert.equal(noHeader.status, 403);
      });

      it('sets an HttpOnly, SameSite=Lax cookie (Secure behind HTTPS) and logout clears it', async () => {
        const res = await fetch(`${s.base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-R4F-CSRF': '1', 'X-Forwarded-Proto': 'https' },
          body: JSON.stringify({ email: CREW_EMAIL, password: CREW_PASSWORD }),
        });
        const set = res.headers.get('set-cookie');
        assert.match(set, /^r4f_session=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);
        const plain = client(s.base);
        await plain.unlock();
        assert.equal((await plain.get('/api/batch/batches')).status, 200);
        const out = await plain.req('POST', '/api/auth/logout');
        assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
        assert.doesNotMatch(out.headers.get('set-cookie'), /Secure/);
        assert.equal((await plain.get('/api/batch/batches')).status, 401);
      });

      it('throttles wrong logins per IP', async () => {
        const bad = client(s.base);
        const statuses = [];
        for (let i = 0; i < 6; i++) {
          statuses.push(
            (await bad.req('POST', '/api/auth/login', { json: { email: CREW_EMAIL, password: 'wrong' }, headers: { 'X-Forwarded-For': '203.0.113.9' } })).status,
          );
        }
        assert.deepEqual(statuses, [401, 401, 401, 401, 429, 429]);
      });
    });

    describe('upload', () => {
      it('rejects non-PDFs such as .docx with a clear "export to PDF" message, and audits it without the name', async () => {
        const batch = await c.newBatch();
        const docx = await c.upload(batch.id, 'Duty Assignment - A. Testpilot.docx', fakeDocx());
        assert.equal(docx.status, 415);
        const body = await docx.json();
        assert.equal(body.code, 'not_pdf');
        assert.equal(body.error, '"Duty Assignment - A. Testpilot.docx" is a Word or other document file, not a PDF. Export it to PDF first (in Word: File > Save As > PDF), then upload the PDF.');
        const renamed = await c.upload(batch.id, 'Renamed.pdf', fakeDocx());
        assert.equal(renamed.status, 415);
        assert.match((await renamed.json()).error, /not a PDF\. Export it to PDF first/);
        const text = await c.upload(batch.id, 'notes.txt', Buffer.from('just some text'));
        assert.match((await text.json()).error, /"notes.txt" is not a PDF\. Export it to PDF first/);
        const damaged = await c.upload(batch.id, 'Damaged.pdf', Buffer.from('%PDF-1.7\nthis is not really a pdf'));
        assert.equal(damaged.status, 422);
        assert.match((await damaged.json()).error, /could not be read as a PDF/);
        assert.equal((await c.upload(batch.id, 'Empty.pdf', Buffer.alloc(0))).status, 422);
        assert.equal((await c.batch(batch.id)).documents.length, 0);
        const audit = await repo.listAudit({ entityType: 'batch', entityId: batch.id });
        assert.deepEqual(audit.map((a) => [a.action, a.details.code]), [
          ['batch.create', undefined],
          ['batch.document.reject', 'not_pdf'],
          ['batch.document.reject', 'not_pdf'],
          ['batch.document.reject', 'not_pdf'],
          ['batch.document.reject', 'unreadable'],
          ['batch.document.reject', 'empty'],
        ]);
        assert.doesNotMatch(JSON.stringify(audit), /Testpilot|Renamed|notes/);
      });

      it('keeps each original, its SHA-256 and its file name', async () => {
        const batch = await c.newBatch();
        const pdf = await fakeLetterPdf({ pilot: 'A. Testpilot', pages: 2 });
        const res = await c.upload(batch.id, 'Duty Assignment – A. Testpilot.pdf', pdf);
        assert.equal(res.status, 201);
        const { document } = await res.json();
        assert.deepEqual([document.filename, document.originalSha256, document.originalSize, document.pageCount, document.status], [
          'Duty Assignment – A. Testpilot.pdf',
          sha256(pdf),
          pdf.length,
          2,
          'pending',
        ]);
        const original = await c.get(`/api/batch/batches/${batch.id}/documents/${document.id}/original.pdf`);
        assert.equal(original.headers.get('content-type'), 'application/pdf');
        assert.match(original.headers.get('content-disposition'), /filename\*=UTF-8''Duty%20Assignment%20%E2%80%93%20A\.%20Testpilot\.pdf/);
        assert.equal(sha256(Buffer.from(await original.arrayBuffer())), sha256(pdf));
      });

      it('enforces the per-file size and per-batch count limits', async () => {
        const batch = await c.newBatch();
        const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(300_000, 0x20)]);
        const res = await c.upload(batch.id, 'Big.pdf', big);
        assert.equal(res.status, 413);
        assert.equal((await res.json()).error, '"Big.pdf" is larger than 0.25 MB.');
        const pdf = await fakeLetterPdf();
        for (let i = 0; i < 8; i++) assert.equal((await c.upload(batch.id, `L${i}.pdf`, pdf)).status, 201);
        const ninth = await c.upload(batch.id, 'L9.pdf', pdf);
        assert.equal(ninth.status, 409);
        assert.match((await ninth.json()).error, /at most 8 documents/);
      });
    });

    describe('serials', () => {
      it('the DA scope is separate from the Tech Log per-tail scopes', async () => {
        const f1 = await (await c.req('POST', '/api/forms/tech-log-form1/submit', { json: { values: form1Values(), pin: '1234', intentConfirmed: true } })).json();
        assert.equal(f1.serial, '3AB 000001');
        const { batch, docs } = await readyBatch(c, [{}, {}]);
        const a = await (await c.sign(batch.id, docs[0].id)).json();
        assert.equal(a.document.serial, 'DA-0001');
        const f2 = await (await c.req('POST', '/api/forms/tech-log-form1/submit', { json: { values: form1Values(), pin: '1234', intentConfirmed: true } })).json();
        assert.equal(f2.serial, '3AB 000002');
        const b = await (await c.sign(batch.id, docs[1].id)).json();
        assert.equal(b.document.serial, 'DA-0002');
        assert.deepEqual((await repo.listSerials({ scope: 'DA' })).map((x) => x.formatted), ['DA-0001', 'DA-0002']);
        assert.deepEqual((await repo.listSerials({ scope: 'N123AB' })).map((x) => x.formatted), ['3AB 000001', '3AB 000002']);
        assert.deepEqual(await repo.getSerialScope('DA'), { scope: 'DA', prefix: 'DA-', padding: 4, startNumber: 1, nextNumber: 3 });
        // A Tech Log page can't claim the DA counter by using "DA" as its tail.
        const clash = await c.req('POST', '/api/forms/tech-log-form1/submit', { json: { values: { ...form1Values(), tail: 'da' }, pin: '1234', intentConfirmed: true } });
        assert.equal(clash.status, 400);
        assert.match((await clash.json()).error, /tail "DA" is reserved for document serials/);
        assert.equal((await repo.getSerialScope('DA')).nextNumber, 3);
      });

      it('issues serials only on sign: never on upload, preview, placement or skip', async () => {
        const before = (await repo.listSerials({ scope: 'DA' })).length;
        const { batch, docs } = await readyBatch(c, [{}, {}]);
        for (let i = 0; i < 3; i++) {
          const preview = await c.get(`/api/batch/batches/${batch.id}/documents/${docs[0].id}/preview.pdf`);
          assert.equal(preview.status, 200);
          assert.ok((await pageContent(Buffer.from(await preview.arrayBuffer()))).includes(hexText('DRAFT')));
          await c.get(`/api/batch/batches/${batch.id}/documents/${docs[0].id}/original.pdf`);
        }
        assert.equal((await c.placeDoc(batch.id, docs[0].id, { ...LAST_PAGE_BOX, x: 0.5 })).status, 200);
        assert.equal((await c.skip(batch.id, docs[1].id)).status, 200);
        assert.equal((await c.skip(batch.id, docs[1].id)).status, 200);
        assert.equal((await repo.listSerials({ scope: 'DA' })).length, before);
        const signed = await (await c.sign(batch.id, docs[0].id)).json();
        assert.equal((await repo.listSerials({ scope: 'DA' })).length, before + 1);
        assert.equal(signed.document.serial, `DA-${String(before + 1).padStart(4, '0')}`);
      });

      it('a double tap signs once: concurrent and repeated requests get the same serial', async () => {
        const { batch, docs } = await readyBatch(c, [{}]);
        const before = (await repo.listSerials({ scope: 'DA' })).length;
        const results = await Promise.all(Array.from({ length: 6 }, () => c.sign(batch.id, docs[0].id).then(async (r) => [r.status, await r.json()])));
        assert.deepEqual(new Set(results.map(([status]) => status)), new Set([200]));
        const serials = new Set(results.map(([, j]) => j.document.serial));
        assert.equal(serials.size, 1);
        assert.equal(results.filter(([, j]) => !j.alreadySigned).length, 1);
        const again = await (await c.sign(batch.id, docs[0].id)).json();
        assert.equal(again.alreadySigned, true);
        assert.equal(again.document.serial, [...serials][0]);
        assert.equal((await repo.listSerials({ scope: 'DA' })).length, before + 1);
        const audit = await repo.listAudit({ entityType: 'batch_document', entityId: docs[0].id });
        assert.equal(audit.filter((a) => a.action === 'batch.document.sign').length, 1);
        assert.equal((await c.placeDoc(batch.id, docs[0].id, LAST_PAGE_BOX)).status, 409);
        assert.equal((await c.skip(batch.id, docs[0].id)).status, 409);
      });

      it('needs a signature and a placement before it will issue a number', async () => {
        const batch = await c.newBatch();
        const { document } = await (await c.upload(batch.id, 'L.pdf', await fakeLetterPdf())).json();
        assert.match((await (await c.sign(batch.id, document.id)).json()).error, /Add the signature/);
        await c.signature(batch.id);
        assert.match((await (await c.sign(batch.id, document.id)).json()).error, /Choose where the signature goes/);
        assert.equal((await repo.getBatchDocument(document.id)).serial, null);
      });
    });

    describe('placement', () => {
      it('applies the batch placement to every document, scaled to its page and on its last page', async () => {
        const { batch, docs } = await readyBatch(c, [{}, { size: [595.28, 841.89], pages: 2 }, { pages: 3 }]);
        const signed = [];
        for (const d of docs) signed.push((await (await c.sign(batch.id, d.id)).json()).document);
        for (const [i, [w, h], pages] of [[0, [612, 792], 1], [1, [595.28, 841.89], 2], [2, [612, 792], 3]]) {
          const pdf = Buffer.from(await (await c.get(`/api/batch/batches/${batch.id}/documents/${signed[i].id}/signed.pdf`)).arrayBuffer());
          const last = pages - 1;
          assert.equal(await imageCount(pdf, last), 1, `doc ${i} has the signature on its last page`);
          for (let p = 0; p < last; p++) assert.equal(await imageCount(pdf, p), 0);
          const [img] = imageDraws(await pageContent(pdf, last));
          const box = { x: 0.12 * w, y: h - 0.81 * h, w: 0.3 * w, h: 0.07 * h };
          assert.ok(img.x >= box.x - 0.01 && img.x + img.w <= box.x + box.w + 0.01, `doc ${i} x within box`);
          assert.ok(img.y >= box.y - 0.01 && img.y + img.h <= box.y + box.h + 0.01, `doc ${i} y within box`);
          assert.ok(Math.abs(img.x + img.w / 2 - (box.x + box.w / 2)) < 0.01, `doc ${i} centered`);
          assert.ok((await pageContent(pdf, last)).includes(hexText(signedDate(new Date(signed[i].signedAt), 'America/New_York'))), 'signed date stamped beside it');
          assert.deepEqual(signed[i].placement, LAST_PAGE_BOX);
        }
      });

      it('an adjustment on one document applies to that document only and is audited', async () => {
        const { batch, docs } = await readyBatch(c, [{}, {}, {}]);
        const moved = { page: 0, anchor: 'start', x: 0.55, y: 0.1, w: 0.25, h: 0.05 };
        assert.equal((await c.placeDoc(batch.id, docs[1].id, moved)).status, 200);
        const viaSign = { ...LAST_PAGE_BOX, y: 0.6 };
        const results = [];
        results.push((await (await c.sign(batch.id, docs[0].id)).json()).document);
        results.push((await (await c.sign(batch.id, docs[1].id)).json()).document);
        results.push((await (await c.sign(batch.id, docs[2].id, { placement: viaSign })).json()).document);
        assert.deepEqual(results.map((d) => d.placement), [LAST_PAGE_BOX, moved, viaSign]);
        const [img] = imageDraws(await pageContent(Buffer.from(await (await c.get(`/api/batch/batches/${batch.id}/documents/${docs[1].id}/signed.pdf`)).arrayBuffer())));
        assert.ok(img.x > 0.55 * 612 - 0.01 && img.y > 792 * 0.85 - 0.01);
        const actions = async (id) => (await repo.listAudit({ entityType: 'batch_document', entityId: id })).map((a) => a.action);
        assert.deepEqual(await actions(docs[0].id), ['batch.document.upload', 'batch.document.sign']);
        assert.deepEqual(await actions(docs[1].id), ['batch.document.upload', 'batch.document.placement', 'batch.document.sign', 'batch.document.download']);
        assert.deepEqual(await actions(docs[2].id), ['batch.document.upload', 'batch.document.placement', 'batch.document.sign']);
        // null goes back to the batch placement.
        const { docs: [d] } = await readyBatch(c, [{}]);
        assert.equal((await (await c.placeDoc(d.batchId, d.id, moved)).json()).document.placement.x, 0.55);
        assert.equal((await (await c.placeDoc(d.batchId, d.id, null)).json()).document.placement, null);
      });

      it('rejects a placement off the page', async () => {
        const { batch } = await readyBatch(c, [{}]);
        const res = await c.place(batch.id, { page: 0, anchor: 'end', x: 0.9, y: 0.5, w: 0.3, h: 0.1 });
        assert.equal(res.status, 400);
        assert.match((await res.json()).error, /on the page/);
      });

      it('rejects anchor "end" with page > 0 and reports the resolved page on success (#95)', async () => {
        const batch = await c.newBatch();
        const { document } = await (await c.upload(batch.id, 'Six Page Letter.pdf', await fakeLetterPdf({ pages: 6 }))).json();
        assert.equal(document.pageCount, 6);

        // The exact #95 repro: page updated on a last-page placement without flipping anchor.
        const footgun = await c.placeDoc(batch.id, document.id, { page: 4, anchor: 'end', x: 0.2, y: 0.4, w: 0.3, h: 0.05 });
        assert.equal(footgun.status, 400);
        assert.match(
          (await footgun.json()).error,
          /^placement\.anchor "end" only supports page: 0 \(last page\); use anchor: "start" for explicit 0-based page indices$/,
        );
        assert.equal((await repo.getBatchDocument(document.id)).placement, null, 'the refused placement was not stored');

        // Explicit "start" on page 4 resolves to 0-based page 4 / 1-based page 5.
        const start = await c.placeDoc(batch.id, document.id, { page: 4, anchor: 'start', x: 0.2, y: 0.4, w: 0.3, h: 0.05 });
        assert.equal(start.status, 200);
        const startBody = await start.json();
        assert.deepEqual([startBody.resolvedPage, startBody.resolvedPageNumber], [4, 5]);
        assert.deepEqual(startBody.document.placement, { page: 4, anchor: 'start', x: 0.2, y: 0.4, w: 0.3, h: 0.05 });

        // An omitted anchor defaults to "start" and resolves the same way.
        const omitted = await c.placeDoc(batch.id, document.id, { page: 4, x: 0.2, y: 0.4, w: 0.3, h: 0.05 });
        assert.equal(omitted.status, 200);
        const omittedBody = await omitted.json();
        assert.deepEqual([omittedBody.resolvedPage, omittedBody.resolvedPageNumber], [4, 5]);
        assert.equal(omittedBody.document.placement.anchor, 'start');

        // "end" is still valid for the last page itself: on 6 pages it resolves to page 6.
        const end = await c.placeDoc(batch.id, document.id, { page: 0, anchor: 'end', x: 0.2, y: 0.4, w: 0.3, h: 0.05 });
        assert.equal(end.status, 200);
        const endBody = await end.json();
        assert.deepEqual([endBody.resolvedPage, endBody.resolvedPageNumber], [5, 6]);

        // A date box on its own page reports its resolved page alongside the signature's.
        const withDate = await c.placeDoc(batch.id, document.id, {
          page: 0,
          anchor: 'end',
          x: 0.2,
          y: 0.4,
          w: 0.3,
          h: 0.05,
          date: { page: 2, anchor: 'start', x: 0.15, y: 0.1, w: 0.18, h: 0.025 },
        });
        assert.equal(withDate.status, 200);
        const withDateBody = await withDate.json();
        assert.deepEqual(
          [withDateBody.resolvedPage, withDateBody.resolvedPageNumber, withDateBody.resolvedDatePage, withDateBody.resolvedDatePageNumber],
          [5, 6, 2, 3],
        );

        // "end" with page > 0 is refused on the date box too.
        const dateFootgun = await c.placeDoc(batch.id, document.id, {
          page: 0,
          anchor: 'end',
          x: 0.2,
          y: 0.4,
          w: 0.3,
          h: 0.05,
          date: { page: 2, anchor: 'end', x: 0.15, y: 0.1, w: 0.18, h: 0.025 },
        });
        assert.equal(dateFootgun.status, 400);
        assert.match(
          (await dateFootgun.json()).error,
          /^placement\.date\.anchor "end" only supports page: 0 \(last page\); use anchor: "start" for explicit 0-based page indices$/,
        );

        // Clearing the document placement with no batch placement left reports no resolved pages.
        const cleared = await c.placeDoc(batch.id, document.id, null);
        assert.equal(cleared.status, 200);
        const clearedBody = await cleared.json();
        assert.equal(clearedBody.document.placement, null);
        assert.equal(clearedBody.resolvedPage, undefined);
        assert.equal(clearedBody.resolvedPageNumber, undefined);
      });

      it('auto-detects signature and date placement on upload and signs without manual placement', async () => {
        const doc = await PDFDocument.create();
        const font = await doc.embedFont(StandardFonts.Helvetica);
        const bold = await doc.embedFont(StandardFonts.HelveticaBold);
        const page = doc.addPage([612, 792]);
        page.drawText('555-0100, Fake Ops', { x: 481, y: 764, size: 9, font });
        page.drawText('DUTY ASSIGNMENT', { x: 90, y: 670, size: 14, font: bold });
        page.drawText('To: A. Testpilot', { x: 90, y: 611, size: 10, font });
        page.drawText('Chief Pilot or Director of Operations signature and date make this the assignment of record.', { x: 90, y: 460, size: 9, font });
        page.drawLine({ start: { x: 90, y: 415.35 }, end: { x: 522, y: 415.35 }, thickness: 0.7 });
        page.drawText('Authorized signature', { x: 95.5, y: 406.7, size: 8, font, color: rgb(0.3, 0.3, 0.3) });
        page.drawText('Date signed', { x: 369.1, y: 406.7, size: 8, font, color: rgb(0.3, 0.3, 0.3) });
        const pdfBytes = Buffer.from(await doc.save());

        const batch = await c.newBatch();
        assert.equal((await c.signature(batch.id)).status, 200);
        const up = await c.upload(batch.id, 'Duty Assignment - A. Testpilot.pdf', pdfBytes);
        assert.equal(up.status, 201);
        const uploaded = (await up.json()).document;
        assert.ok(uploaded.placement, 'auto-detected placement stored on upload');
        assert.ok(uploaded.placement.date, 'auto-detected date rect stored on upload');
        const sigBox = placementBox({ width: 612, height: 792 }, uploaded.placement);
        assert.ok(Math.abs(sigBox[1] - 415.35) < 3, `expected signature bottom near 415.35, got ${sigBox[1]}`);

        const signRes = await c.sign(batch.id, uploaded.id);
        assert.equal(signRes.status, 200);
        const signed = (await signRes.json()).document;
        assert.deepEqual(signed.placement, uploaded.placement);

        const signedPdf = Buffer.from(await (await c.get(`/api/batch/batches/${batch.id}/documents/${uploaded.id}/signed.pdf`)).arrayBuffer());
        const [img] = imageDraws(await pageContent(signedPdf, 0));
        assert.ok(img.y >= 413 && img.y <= 455, `signature drawn on line (y=${img.y})`);
        const content = await pageContent(signedPdf, 0);
        assert.ok(content.includes(hexText(signedDate(new Date(signed.signedAt), 'America/New_York'))));
        assert.ok(content.includes(hexText(signed.serial)));
      });
    });

    describe('ZIP download', () => {
      it('contains every signed PDF as DA-NNNN_<name>.pdf plus a manifest listing unsigned ones', async () => {
        const { batch, docs } = await readyBatch(c, [{}, {}, {}, {}, {}]);
        const signed = {};
        for (const i of [0, 2, 3]) signed[i] = (await (await c.sign(batch.id, docs[i].id)).json()).document;
        await c.skip(batch.id, docs[1].id);
        const res = await c.get(`/api/batch/batches/${batch.id}/download.zip`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'application/zip');
        assert.match(res.headers.get('content-disposition'), new RegExp(`^attachment; filename="DA-batch-${batch.id}-\\d{4}-\\d{2}-\\d{2}\\.zip"`));
        const zipBytes = Buffer.from(await res.arrayBuffer());
        const entries = readZip(zipBytes);
        const names = entries.map((e) => e.name);
        assert.deepEqual(names, [
          `${signed[0].serial}_Duty Assignment - A. Testpilot.pdf`,
          `${signed[2].serial}_Duty Assignment - C. Fakeaviator.pdf`,
          `${signed[3].serial}_Duty Assignment - D. Mockflyer.pdf`,
          'manifest.csv',
        ]);
        for (const [k, i] of [[0, 0], [1, 2], [2, 3]]) {
          const pdf = entries[k].data;
          assert.equal(sha256(pdf), signed[i].signedSha256);
          assert.equal((await PDFDocument.load(pdf)).getPageCount(), 1);
          assert.ok((await pageContent(pdf)).includes(hexText(signed[i].serial)), 'serial stamped on page 1');
        }
        const manifest = parseCsv(entries[3].data.toString('utf8'));
        assert.deepEqual(
          manifest.map((r) => [r.position, r.serial, r.status, r.note, r.original_filename, r.signer]),
          [
            ['1', signed[0].serial, 'signed', '', 'Duty Assignment - A. Testpilot.pdf', 'A. Testpilot'],
            ['2', '', 'unsigned', 'skipped', 'Duty Assignment - B. Samplecopilot.pdf', ''],
            ['3', signed[2].serial, 'signed', '', 'Duty Assignment - C. Fakeaviator.pdf', 'A. Testpilot'],
            ['4', signed[3].serial, 'signed', '', 'Duty Assignment - D. Mockflyer.pdf', 'A. Testpilot'],
            ['5', '', 'unsigned', 'not signed', 'Duty Assignment - E. Placeholder.pdf', ''],
          ],
        );
        for (const [i, row] of manifest.entries()) {
          assert.equal(row.original_sha256, docs[i].originalSha256);
          if (row.status === 'signed') {
            assert.equal(row.signed_sha256, sha256(entries.find((e) => e.name === row.signed_filename).data));
            assert.match(row.signed_at_utc, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
          } else assert.deepEqual([row.signed_sha256, row.signed_filename, row.signed_at_utc], ['', '', '']);
        }
        const [download] = (await repo.listAudit({ entityType: 'batch', entityId: batch.id })).filter((a) => a.action === 'batch.download');
        assert.deepEqual(download.details, {
          signed: 3,
          unsigned: 2,
          serials: [signed[0].serial, signed[2].serial, signed[3].serial],
          complete: true,
          zipSha256: sha256(zipBytes),
          bytes: zipBytes.length,
        });
      });

      it('a single signed PDF downloads with its DA name and is audited', async () => {
        const { batch, docs } = await readyBatch(c, [{}]);
        const { document } = await (await c.sign(batch.id, docs[0].id)).json();
        const res = await c.get(`/api/batch/batches/${batch.id}/documents/${docs[0].id}/signed.pdf?download`);
        assert.match(res.headers.get('content-disposition'), new RegExp(`^attachment; filename="${document.serial}_Duty Assignment - A\\. Testpilot\\.pdf"`));
        const actions = (await repo.listAudit({ entityType: 'batch_document', entityId: docs[0].id })).map((a) => a.action);
        assert.deepEqual(actions, ['batch.document.upload', 'batch.document.sign', 'batch.document.download']);
      });
    });

    describe('stamp failure', () => {
      it('voids the issued serial with a reason, never reuses it, and the retry gets the next one', async () => {
        let failNext = true;
        const flaky = async (pdf, opts) => {
          if (opts.serial && failNext) {
            failNext = false;
            throw new Error('simulated stamp failure');
          }
          return stampDocument(pdf, opts);
        };
        const fs2 = await startServer(repo, { stamp: flaky });
        const c2 = client(fs2.base);
        await c2.unlock();
        await c2.verifyPin();
        try {
          const { batch, docs } = await readyBatch(c2, [{}]);
          const failed = await c2.sign(batch.id, docs[0].id);
          assert.equal(failed.status, 500);
          const body = await failed.json();
          assert.match(body.voidedSerial, /^DA-\d{4}$/);
          assert.equal(body.error, `Signing failed and serial ${body.voidedSerial} was voided (it will not be reused). Tap Sign to try again.`);
          const voided = (await repo.listSerials({ scope: 'DA' })).find((x) => x.formatted === body.voidedSerial);
          assert.deepEqual([voided.status, voided.voidReason, voided.batchDocumentId], ['void', 'PDF stamp failed after issue', docs[0].id]);
          const doc = await repo.getBatchDocument(docs[0].id);
          assert.deepEqual([doc.status, doc.serial, doc.lastError], ['pending', null, 'PDF stamp failed after issue']);

          const retry = await (await c2.sign(batch.id, docs[0].id)).json();
          assert.equal(retry.document.serialNumber, voided.number + 1);
          const zip = readZip(Buffer.from(await (await c2.get(`/api/batch/batches/${batch.id}/download.zip`)).arrayBuffer()));
          const [row] = parseCsv(zip.find((e) => e.name === 'manifest.csv').data.toString('utf8'));
          assert.equal(row.voided_serials, body.voidedSerial);
          assert.equal(row.serial, retry.document.serial);
          const actions = (await repo.listAudit({ entityType: 'batch_document', entityId: docs[0].id })).map((a) => a.action);
          assert.deepEqual(actions, ['batch.document.upload', 'batch.document.sign_failed', 'batch.document.sign']);
          const serialAudit = await repo.listAudit({ entityType: 'serial', entityId: `DA:${voided.number}` });
          assert.deepEqual(serialAudit.map((a) => a.action), ['serial.issue', 'serial.void']);
        } finally {
          await fs2.close();
        }
      });

      it('a PDF that fails the pre-flight stamp is refused before any number is issued', async () => {
        const broken = async () => {
          throw new Error('cannot stamp');
        };
        const fs3 = await startServer(repo, { stamp: broken });
        const c3 = client(fs3.base);
        await c3.unlock();
        await c3.verifyPin();
        try {
          const { batch, docs } = await readyBatch(c3, [{}]);
          const before = (await repo.listSerials({ scope: 'DA' })).length;
          const res = await c3.sign(batch.id, docs[0].id);
          assert.equal(res.status, 422);
          assert.match((await res.json()).error, /No serial was used/);
          assert.equal((await repo.listSerials({ scope: 'DA' })).length, before);
        } finally {
          await fs3.close();
        }
      });
    });

    describe('signer profile', () => {
      it('saves the drawn signature to the profile and reuses it on the next batch', async () => {
        const first = await c.newBatch();
        const set = await (await c.signature(first.id, { signerName: 'A. Testpilot (profile test)', saveToProfile: true })).json();
        const profileId = set.batch.signerProfileId;
        const { signers } = await (await c.get('/api/batch/signers')).json();
        const profile = signers.find((p) => p.id === profileId);
        assert.equal(profile.hasSignature, true);
        const png = Buffer.from(await (await c.get(`/api/batch/signers/${profileId}/signature.png`)).arrayBuffer());
        assert.equal(png.subarray(1, 4).toString(), 'PNG');
        const second = await c.newBatch();
        const reused = await (await c.req('PUT', `/api/batch/batches/${second.id}/signature`, { json: { signerProfileId: profileId, useSaved: true } })).json();
        assert.equal(reused.batch.signatureSha256, profile.signatureSha256);
        assert.equal(reused.batch.signerName, 'A. Testpilot (profile test)');
        const bad = await c.req('PUT', `/api/batch/batches/${second.id}/signature`, { json: { signerName: 'X', signature: 'data:image/png;base64,AAAA' } });
        assert.equal(bad.status, 400);
      });
    });

    describe('restart', () => {
      it('a batch, its PDFs and its signatures survive a restart (new process, same database)', async () => {
        const { batch, docs } = await readyBatch(c, [{}, {}]);
        const signed = (await (await c.sign(batch.id, docs[0].id)).json()).document;
        const repo2 = await store.open();
        const s2 = await startServer(repo2);
        try {
          const c2 = client(s2.base);
          await c2.unlock();
          await c2.verifyPin();
          const { batch: again, documents } = await c2.batch(batch.id);
          assert.equal(again.hasSignature, true);
          assert.deepEqual(again.placement, LAST_PAGE_BOX);
          assert.deepEqual(documents.map((d) => [d.status, d.serial, d.originalSha256]), [
            ['signed', signed.serial, docs[0].originalSha256],
            ['pending', null, docs[1].originalSha256],
          ]);
          const next = (await (await c2.sign(batch.id, docs[1].id)).json()).document;
          assert.equal(next.serialNumber, signed.serialNumber + 1);
          const zip = readZip(Buffer.from(await (await c2.get(`/api/batch/batches/${batch.id}/download.zip`)).arrayBuffer()));
          assert.equal(sha256(zip[0].data), signed.signedSha256);
          assert.equal(zip.length, 3);
        } finally {
          await s2.close();
          await repo2.close();
        }
      });
    });
  });
}

describe('batch UI assets and unauthenticated gate', () => {
  it('requires login on batch APIs while serving the batch UI and PDF.js worker', async () => {
    const { createRepository } = await import('../../src/storage/index.js');
    const repo = await createRepository({ dbPath: ':memory:' });
    await repo.migrate();
    const s = await startServer(repo);
    try {
      const c = client(s.base);
      const sess = await (await c.get('/api/batch/session')).json();
      assert.deepEqual([sess.enabled, sess.unlocked], [true, false]);
      assert.equal((await c.get('/api/batch/batches')).status, 401);
      const page = await fetch(`${s.base}/batch/`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
      assert.match(await page.text(), /Choose PDFs/);
      const icon = await fetch(`${s.base}/apple-touch-icon.png`);
      assert.equal(icon.headers.get('content-type'), 'image/png');
      const worker = await fetch(`${s.base}/vendor/pdfjs/legacy/build/pdf.worker.min.mjs`);
      assert.equal(worker.status, 200);
    } finally {
      await s.close();
      await repo.close();
    }
  });
});
