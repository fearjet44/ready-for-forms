import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../../src/app.js';
import { createBatchService } from '../../src/batch/service.js';
import { stampDocument } from '../../src/batch/pdf.js';
import { placementBox, resolveDatePageIndex } from '../../src/batch/placement.js';
import { loadConfig } from '../../src/config.js';
import { loadRegistry } from '../../src/forms/registry.js';
import { decodePngDataUrl } from '../../src/forms/values.js';
import { fakeSignaturePng } from '../fixtures/values.js';
import { hexText, imageCount, pageContent, seedUser, silentLogger } from '../helpers.js';
import { batchBackends } from './backends.js';
import { fakeLetterPdf } from './fixtures.js';

const registry = loadRegistry(new URL('../../forms/', import.meta.url).pathname);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const CREW_EMAIL = 'pilot@example.com';
const CREW_PASSWORD = 'long-test-passphrase';
const DATE_BOX = { x: 0.2155, y: 0.2709, w: 0.3, h: 0.0227 };
const SIG_BOX = { page: 0, anchor: 'end', x: 0.12, y: 0.74, w: 0.3, h: 0.07, date: DATE_BOX };

describe('Date Signed stamp (#96)', () => {
  it('draws an explicit placement.date at the placed coordinates, including on another page', async () => {
    const pdf = await fakeLetterPdf({ pages: 2 });
    const signaturePng = decodePngDataUrl(fakeSignaturePng());
    const placement = {
      page: 0,
      anchor: 'end',
      x: 0.12,
      y: 0.74,
      w: 0.3,
      h: 0.07,
      date: { ...DATE_BOX, page: 0, anchor: 'start' },
    };
    const stamped = await stampDocument(pdf, {
      serial: '',
      includeSerial: false,
      placement,
      signaturePng,
      dateText: '2026-12-23',
    });
    assert.equal(stamped.signatures.length, 1);
    assert.equal(stamped.signatures[0].pageIndex, 1);
    assert.equal(stamped.signatures[0].datePageIndex, 0);
    assert.equal(resolveDatePageIndex(placement, 2), 0);
    const expected = placementBox({ width: 612, height: 792 }, placement.date);
    assert.deepEqual(
      stamped.signatures[0].dateBox.map((n) => Math.round(n * 100) / 100),
      expected.map((n) => Math.round(n * 100) / 100),
    );
    assert.ok((await pageContent(stamped.pdf, 0)).includes(hexText('2026-12-23')), 'date lands on the Date Signed page');
    assert.equal((await pageContent(stamped.pdf, 1)).includes(hexText('2026-12-23')), false, 'date is not also drawn beside the signature');
    assert.equal(await imageCount(stamped.pdf, 1), 1);
  });

  it('keeps the Document 13 date box on the signing line instead of falling back beside the signature', async () => {
    const pdf = await fakeLetterPdf();
    const signaturePng = decodePngDataUrl(fakeSignaturePng());
    const placement = { page: 0, anchor: 'end', x: 0.12, y: 0.78, w: 0.34, h: 0.07, date: DATE_BOX };
    const stamped = await stampDocument(pdf, { serial: '', includeSerial: false, placement, signaturePng, dateText: '2026-12-23' });
    const [dx, dy] = stamped.signatures[0].dateBox;
    const [sx, sy] = stamped.signatures[0].box;
    assert.ok(Math.abs(dx - DATE_BOX.x * 612) < 1, `date x ${dx} follows placement.date`);
    assert.ok(Math.abs(dy - (792 - (DATE_BOX.y + DATE_BOX.h) * 792)) < 1, `date y ${dy} follows placement.date`);
    assert.ok(Math.abs(dx - sx) > 20 || Math.abs(dy - sy) > 20, 'date is not stamped on the signature box');
    assert.ok((await pageContent(stamped.pdf)).includes(hexText('2026-12-23')));
  });
});

for (const backend of batchBackends()) {
  describe(`batch date field and co-signers over HTTP (${backend.name})`, () => {
    let store;
    let repo;
    let server;
    let base;
    let cookie = '';
    let clockMs;
    let sentEmails;

    const req = async (method, p, { json, body, headers = {}, auth = true } = {}) => {
      const h = { ...(method === 'GET' ? {} : { 'X-R4F-CSRF': '1' }), ...headers };
      if (auth && cookie) h.Cookie = cookie;
      if (json !== undefined) {
        h['Content-Type'] = 'application/json';
        body = JSON.stringify(json);
      }
      const res = await fetch(base + p, { method, headers: h, body });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return res;
    };

    before(async () => {
      clockMs = Date.parse('2026-12-23T15:00:00.000Z');
      sentEmails = [];
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      await seedUser(repo, { email: CREW_EMAIL, displayName: 'A. Testpilot', role: 'pilot', password: CREW_PASSWORD, pin: '1234' });
      const config = { ...loadConfig({ BATCH_MAX_FILES: '8', BATCH_MAX_FILE_MB: '0.25', DRY_RUN: '0', MAIL_FROM: 'noreply@example.com' }), outDir: mkdtempSync(path.join(tmpdir(), 'r4f-out-')) };
      const send = async (_cfg, msg) => {
        sentEmails.push(msg);
        return { id: `msg-${sentEmails.length}` };
      };
      const batchService = createBatchService({
        repo,
        limits: config.batch,
        clock: () => new Date(clockMs),
        waitMs: 5000,
        config,
        send,
      });
      server = createServer({ config, registry, repo, logger: silentLogger, batchService, send });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;
      assert.equal((await req('POST', '/api/auth/login', { json: { email: CREW_EMAIL, password: CREW_PASSWORD } })).status, 200);
      assert.equal((await req('POST', '/api/auth/verify-batch-pin', { json: { pin: '1234', intentConfirmed: true } })).status, 200);
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
    });

    async function readyDoc({ pages = 2 } = {}) {
      const batch = (await (await req('POST', '/api/batch/batches', { json: { timezone: 'America/New_York' } })).json()).batch;
      const uploaded = await req('POST', `/api/batch/batches/${batch.id}/documents?name=${encodeURIComponent('Operating Agreement.pdf')}`, {
        body: await fakeLetterPdf({ pages }),
        headers: { 'Content-Type': 'application/pdf' },
      });
      assert.equal(uploaded.status, 201, await uploaded.clone().text());
      const doc = (await uploaded.json()).document;
      assert.equal((await req('PUT', `/api/batch/batches/${batch.id}/signature`, { json: { signerName: 'A. Testpilot', signature: fakeSignaturePng() } })).status, 200);
      assert.equal((await req('PUT', `/api/batch/batches/${batch.id}/documents/${doc.id}/placement`, { json: { placement: SIG_BOX } })).status, 200);
      return { batch, doc };
    }

    it('saves a separate Date Signed field and stamps it after the signature box moves (#96)', async () => {
      const { batch, doc } = await readyDoc({ pages: 1 });
      const moved = { ...SIG_BOX, x: 0.4, y: 0.7 };
      assert.equal((await req('PUT', `/api/batch/batches/${batch.id}/documents/${doc.id}/placement`, { json: { placement: moved } })).status, 200);
      const saved = (await (await req('GET', `/api/batch/batches/${batch.id}`)).json()).documents[0];
      assert.deepEqual(saved.placement.date, DATE_BOX);
      const signed = await req('POST', `/api/batch/batches/${batch.id}/documents/${doc.id}/sign`, { json: { placement: moved } });
      assert.equal(signed.status, 200, await signed.clone().text());
      const pdf = Buffer.from(await (await req('GET', `/api/batch/batches/${batch.id}/documents/${doc.id}/signed.pdf`)).arrayBuffer());
      assert.ok((await pageContent(pdf)).includes(hexText('2026-12-23')));
      const verified = await req('POST', '/api/records/verify-file', { body: pdf, headers: { 'Content-Type': 'application/pdf' } });
      assert.equal(verified.status, 200);
      const body = await verified.json();
      assert.equal(body.matched, true);
      assert.equal(body.matchKind, 'batch_document');
    });

    it('routes a held document to two guest co-signers and verifies the final PDF (#97)', async () => {
      const { batch, doc } = await readyDoc({ pages: 2 });
      const held = await req('POST', `/api/batch/batches/${batch.id}/documents/${doc.id}/sign`, { json: { placement: SIG_BOX, holdForCosigners: true } });
      assert.equal(held.status, 200, await held.clone().text());
      const heldJson = await held.json();
      assert.equal(heldJson.held, true);
      assert.equal(heldJson.document.status, 'pending');
      assert.equal(heldJson.document.routingStatus, 'held');
      assert.equal((await req('POST', `/api/batch/batches/${batch.id}/complete`)).status, 409);

      const cosigners = [
        {
          name: 'Jane Doe',
          email: 'jane@example.com',
          requireEmailCode: true,
          placement: { page: 0, anchor: 'start', x: 0.12, y: 0.55, w: 0.34, h: 0.07, date: { x: 0.5, y: 0.58, w: 0.16, h: 0.025 } },
        },
        {
          name: 'John Roe',
          email: 'john@example.com',
          placement: { page: 1, anchor: 'start', x: 0.12, y: 0.62, w: 0.34, h: 0.07, date: { x: 0.5, y: 0.65, w: 0.16, h: 0.025, page: 1, anchor: 'start' } },
        },
      ];
      const saved = await req('PUT', `/api/batch/batches/${batch.id}/documents/${doc.id}/cosigners`, { json: { cosigners } });
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.equal((await saved.json()).document.routingStatus, 'held');

      const before = sentEmails.length;
      const sent = await req('POST', `/api/batch/batches/${batch.id}/documents/${doc.id}/routing/send`, { json: {} });
      assert.equal(sent.status, 200, await sent.clone().text());
      const sentJson = await sent.json();
      assert.equal(sentJson.routed, true);
      assert.equal(sentJson.document.routingStatus, 'in_progress');
      assert.ok(sentJson.invite.guestUrl.includes('/guest-batch/'));
      assert.equal(sentEmails.length, before + 1);
      assert.match(sentEmails.at(-1).text, /jane@example.com|Open the document/);
      const token1 = sentJson.invite.token;

      const guestPage = await fetch(`${base}/guest-batch/${token1}`);
      assert.equal(guestPage.status, 200);
      assert.match(guestPage.headers.get('content-security-policy') || '', /worker-src 'self'/);
      const guestHtml = await guestPage.text();
      assert.doesNotMatch(guestHtml, /auth\.js/);

      const session = await fetch(`${base}/api/guest-batch/${token1}`);
      assert.equal(session.status, 200);
      const sessionJson = await session.json();
      assert.equal(sessionJson.requireEmailCode, true);
      assert.equal(sessionJson.placement.page, 0);
      const guestPdf = await fetch(`${base}/api/guest-batch/${token1}/document.pdf`);
      assert.equal(guestPdf.status, 200);

      const missingCode = await fetch(`${base}/api/guest-batch/${token1}/sign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signerName: 'Jane Doe', signature: fakeSignaturePng(), intentConfirmed: true }),
      });
      assert.equal(missingCode.status, 401);

      assert.equal((await fetch(`${base}/api/guest-batch/${token1}/email-code`, { method: 'POST' })).status, 200);
      const code = sentEmails.at(-1).text.match(/\b(\d{6})\b/)[1];
      const signed1 = await fetch(`${base}/api/guest-batch/${token1}/sign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signerName: 'Jane Doe', signature: fakeSignaturePng(), intentConfirmed: true, emailCode: code }),
      });
      assert.equal(signed1.status, 200, await signed1.clone().text());
      const signed1Json = await signed1.json();
      assert.equal(signed1Json.completed, false);
      assert.equal(signed1Json.nextInviteSent, true);

      const listed = await (await req('GET', `/api/batch/batches/${batch.id}/documents/${doc.id}/cosigners`)).json();
      const pending = listed.invites.find((inv) => inv.status === 'pending');
      assert.ok(pending);
      const mail2 = sentEmails.find((m) => (m.to || []).includes('john@example.com') || String(m.text).includes('john@example.com') || String(m.text).includes('Operating Agreement'));
      assert.ok(mail2);
      const token2 = (listed.invites.find((inv) => inv.recipientEmail === 'john@example.com' && inv.status === 'pending') && null) || null;
      const secondUrl = sentEmails.at(-1).text.match(/\/guest-batch\/([A-Za-z0-9_-]+)/);
      assert.ok(secondUrl, 'second co-signer email includes the guest link');
      const tokenGuest2 = secondUrl[1];

      const signed2 = await fetch(`${base}/api/guest-batch/${tokenGuest2}/sign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signerName: 'John Roe', signature: fakeSignaturePng(), intentConfirmed: true }),
      });
      assert.equal(signed2.status, 200, await signed2.clone().text());
      assert.equal((await signed2.json()).completed, true);

      const done = (await (await req('GET', `/api/batch/batches/${batch.id}`)).json()).documents[0];
      assert.equal(done.status, 'signed');
      assert.equal(done.routingStatus, 'completed');
      const finalPdf = Buffer.from(await (await req('GET', `/api/batch/batches/${batch.id}/documents/${doc.id}/signed.pdf`)).arrayBuffer());
      assert.equal(await imageCount(finalPdf, 0) >= 1, true);
      assert.equal(await imageCount(finalPdf, 1) >= 1, true);
      const verified = await (await req('POST', '/api/records/verify-file', { body: finalPdf, headers: { 'Content-Type': 'application/pdf' } })).json();
      assert.equal(verified.matched, true);
      assert.equal(verified.matchKind, 'batch_document');
      assert.equal(verified.stageVerification.ok, true);
      assert.equal(verified.stageVerification.checked, 3);
      assert.ok(verified.audit.some((a) => a.action === 'batch.document.cosigner_sign'));
      assert.equal(verified.batchDocument.signedSha256, sha256(finalPdf));

      const reused = await fetch(`${base}/api/guest-batch/${token1}`);
      assert.equal(reused.status, 409);
      void token2;
    });

    it('revokes, expires, resends, and cancels co-signer links, then allows signing again (#97)', async () => {
      const { batch, doc } = await readyDoc({ pages: 1 });
      assert.equal(
        (
          await req('PUT', `/api/batch/batches/${batch.id}/documents/${doc.id}/cosigners`, {
            json: {
              cosigners: [{ name: 'Jane Doe', email: 'jane@example.com', placement: { page: 0, anchor: 'end', x: 0.12, y: 0.55, w: 0.34, h: 0.07 } }],
            },
          })
        ).status,
        200,
      );
      const routed = await (await req('POST', `/api/batch/batches/${batch.id}/documents/${doc.id}/sign`, { json: { placement: SIG_BOX } })).json();
      assert.equal(routed.routed, true);
      const firstToken = routed.invite.token;

      const listed = await (await req('GET', `/api/batch/batches/${batch.id}/documents/${doc.id}/cosigners`)).json();
      const open = listed.invites.find((inv) => inv.status === 'pending');
      assert.equal((await req('POST', `/api/batch/batches/${batch.id}/documents/${doc.id}/cosigners/revoke`, { json: { inviteId: open.id } })).status, 200);
      assert.equal((await fetch(`${base}/api/guest-batch/${firstToken}`)).status, 410);

      const resent = await (await req('POST', `/api/batch/batches/${batch.id}/documents/${doc.id}/cosigners/resend`, { json: { ttlMinutes: 30 } })).json();
      assert.ok(resent.token);
      assert.equal((await fetch(`${base}/api/guest-batch/${resent.token}`)).status, 200);

      clockMs += 31 * 60_000;
      assert.equal((await fetch(`${base}/api/guest-batch/${resent.token}`)).status, 410);

      const resent2 = await (await req('POST', `/api/batch/batches/${batch.id}/documents/${doc.id}/cosigners/resend`, { json: {} })).json();
      assert.equal((await fetch(`${base}/api/guest-batch/${resent2.token}`)).status, 200);

      assert.equal((await req('POST', `/api/batch/batches/${batch.id}/documents/${doc.id}/routing/cancel`)).status, 200);
      const cancelledLink = await fetch(`${base}/api/guest-batch/${resent2.token}`);
      assert.ok(cancelledLink.status === 404 || cancelledLink.status === 410, `cancelled link status ${cancelledLink.status}`);
      const afterCancel = (await (await req('GET', `/api/batch/batches/${batch.id}`)).json()).documents[0];
      assert.equal(afterCancel.status, 'pending');
      assert.equal(afterCancel.routingStatus, 'cancelled');

      const again = await req('POST', `/api/batch/batches/${batch.id}/documents/${doc.id}/sign`, { json: { placement: SIG_BOX } });
      assert.equal(again.status, 200, await again.clone().text());
      assert.equal((await again.json()).routed, true);
    });

    it('lets a prepared co-signer list be saved, and finishes a held document with no co-signers (#97)', async () => {
      const { batch, doc } = await readyDoc({ pages: 1 });
      const prepared = await req('PUT', `/api/batch/batches/${batch.id}/documents/${doc.id}/cosigners`, {
        json: { cosigners: [{ name: 'Jane Doe', email: 'jane@example.com', placement: SIG_BOX }] },
      });
      assert.equal(prepared.status, 200, await prepared.clone().text());
      assert.equal((await prepared.json()).signers.filter((s) => s.kind === 'guest').length, 1);

      const held = await (await req('POST', `/api/batch/batches/${batch.id}/documents/${doc.id}/sign`, { json: { holdForCosigners: true, placement: SIG_BOX } })).json();
      assert.equal(held.routed, true, 'saved co-signers are sent when the primary signer signs');

      const other = await readyDoc({ pages: 1 });
      const heldOnly = await (await req('POST', `/api/batch/batches/${other.batch.id}/documents/${other.doc.id}/sign`, { json: { holdForCosigners: true, placement: SIG_BOX } })).json();
      assert.equal(heldOnly.held, true);
      assert.equal((await req('PUT', `/api/batch/batches/${other.batch.id}/documents/${other.doc.id}/cosigners`, { json: { cosigners: [] } })).status, 200);
      const finished = await req('POST', `/api/batch/batches/${other.batch.id}/documents/${other.doc.id}/routing/finish`);
      assert.equal(finished.status, 200, await finished.clone().text());
      assert.equal((await finished.json()).document.status, 'signed');
    });
  });
}
