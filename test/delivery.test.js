import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import {
  decryptDeliverySecret,
  deriveDeliveryKey,
  encryptDeliverySecret,
  generateWebhookSecret,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../src/delivery/crypto.js';
import { createDeliveryService } from '../src/delivery/service.js';
import { assertWebhookUrlSafe, isPrivateIp, validateWebhookUrl } from '../src/delivery/ssrf.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import {
  canRetryJob,
  filterDestinationsForForm,
  jobStatusPillKind,
  summarizeDestinationTarget,
  validateDestinationInput,
} from '../public/delivery/delivery-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const REAL_FORMS_DIR = new URL('../forms/', import.meta.url).pathname;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function makeBlankPdf(width = 612, height = 792) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([width, height]);
  return Buffer.from(await doc.save());
}

describe('Delivery crypto, SSRF guard, UI logic, and UI hardening', () => {
  it('encrypts/decrypts destination secrets and signs/verifies webhook payloads', () => {
    const key = deriveDeliveryKey(TEST_MFA_KEY);
    assert.equal(key.length, 32);

    const secret = generateWebhookSecret();
    assert.match(secret, /^whsec_[A-Za-z0-9_-]+$/);

    const blob = encryptDeliverySecret({ signingSecret: secret }, TEST_MFA_KEY);
    assert.ok(!blob.includes(secret));
    assert.deepEqual(decryptDeliverySecret(blob, TEST_MFA_KEY), { signingSecret: secret });

    const otherKey = Buffer.alloc(32, 9).toString('base64');
    assert.throws(() => decryptDeliverySecret(blob, otherKey));

    const body = JSON.stringify({ event: 'form.signed', id: 1 });
    const nowSec = 1_700_000_000;
    const sig = signWebhookPayload(body, secret, nowSec);
    assert.equal(verifyWebhookSignature(body, sig.signature, secret, { nowSec }), true);
    assert.equal(verifyWebhookSignature(body + ' ', sig.signature, secret, { nowSec }), false);
    assert.equal(verifyWebhookSignature(body, sig.signature, 'whsec_wrong', { nowSec }), false);
    assert.equal(verifyWebhookSignature(body, sig.signature, secret, { nowSec: nowSec + 600, toleranceSec: 300 }), false);
  });

  it('blocks SSRF targets by default and honors allowPrivateUrls when opted in', async () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.4.1', '192.168.1.20', '169.254.169.254', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1']) {
      assert.equal(isPrivateIp(ip), true, `${ip} must be private`);
    }
    assert.equal(isPrivateIp('93.184.216.34'), false);
    assert.equal(isPrivateIp('2606:2800:220:1:248:1893:25c8:1946'), false);

    assert.throws(() => validateWebhookUrl('http://hooks.example.com/hook'), /https/);
    assert.throws(() => validateWebhookUrl('https://user:pass@hooks.example.com/hook'), /credentials/);
    assert.throws(() => validateWebhookUrl('https://localhost/hook'), /localhost/);
    assert.throws(() => validateWebhookUrl('https://169.254.169.254/latest/meta-data'), /private|link-local/);
    assert.equal(validateWebhookUrl('http://127.0.0.1:4000/hook', { allowPrivateUrls: true }), 'http://127.0.0.1:4000/hook');

    await assert.rejects(
      assertWebhookUrlSafe('https://rebind.example.com/hook', {
        allowPrivateUrls: false,
        lookup: async () => [{ address: '10.2.3.4', family: 4 }],
      }),
      /Blocked webhook target/,
    );
    assert.equal(
      await assertWebhookUrlSafe('https://hooks.example.com/hook', {
        allowPrivateUrls: false,
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
      'https://hooks.example.com/hook',
    );
  });

  it('validates UI delivery inputs and helper summaries', () => {
    assert.equal(validateDestinationInput({ name: '', adapter: 'email', scopeType: 'org', events: ['form.signed'] }).ok, false);
    assert.equal(
      validateDestinationInput({
        name: 'Batch Webhook',
        adapter: 'webhook',
        scopeType: 'batch',
        events: ['form.signed'],
        config: { url: 'https://hooks.example.com/b' },
      }).ok,
      false,
    );
    const validEmail = validateDestinationInput({
      name: 'Ops Inbox',
      adapter: 'email',
      scopeType: 'org',
      events: ['form.signed', 'batch.completed'],
      config: { to: 'ops@example.com, acc@example.com', subjectPrefix: '[R4F]' },
    });
    assert.equal(validEmail.ok, true);
    assert.deepEqual(validEmail.value.config.to, ['ops@example.com', 'acc@example.com']);

    assert.equal(jobStatusPillKind('succeeded'), 'green');
    assert.equal(jobStatusPillKind('failed'), 'red');
    assert.equal(canRetryJob({ status: 'dead' }), true);
    assert.equal(canRetryJob({ status: 'succeeded' }), false);
    assert.equal(summarizeDestinationTarget({ adapter: 'email', config: { to: ['a@x.com', 'b@x.com', 'c@x.com'] } }), 'a@x.com, b@x.com (+1)');

    const filtered = filterDestinationsForForm(
      [
        { id: 1, scopeType: 'org', events: ['batch.completed'] },
        { id: 2, scopeType: 'org', events: ['form.signed'] },
        { id: 3, scopeType: 'form', formId: 'tech-log-form1', events: ['form.signed'] },
        { id: 4, scopeType: 'form', formId: 'other', events: ['form.signed'] },
      ],
      'tech-log-form1',
    );
    assert.deepEqual(filtered.map((d) => d.id), [3, 2]);
  });

  it('hardens /delivery/index.html, /delivery/delivery.js, /vault/form.html, and /batch/index.html', async () => {
    const [delivHtml, delivJs, formHtml, formJs, batchHtml, navJs] = await Promise.all([
      readFile(new URL('../public/delivery/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/delivery/delivery.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/vault/form.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/vault/form-control.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/batch/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/nav.js', import.meta.url), 'utf8'),
    ]);

    assert.match(navJs, /id:\s*'delivery'[^}]*href:\s*'\/delivery\/'/);
    for (const html of [delivHtml, formHtml, batchHtml]) {
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
    }
    for (const id of ['destName', 'destAdapter', 'destScope', 'destEmailTo', 'saveDestBtn', 'jobsStatusFilter', 'jobsSearchBtn', 'refreshJobsBtn']) {
      assert.match(delivHtml, new RegExp(`<(?:input|select|button)[^>]*id="${id}"[^>]*\\bdisabled\\b`));
    }
    for (const id of ['fdName', 'fdAdapter', 'fdEmailTo', 'fdWebhookUrl', 'fdSaveBtn']) {
      assert.match(formHtml, new RegExp(`<(?:input|select|button)[^>]*id="${id}"[^>]*\\bdisabled\\b`));
    }
    assert.match(batchHtml, /id="completeBatchBtn"/);
    assert.match(batchHtml, /id="redeliverBatchBtn"/);
    assert.doesNotMatch(delivJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.doesNotMatch(formJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.ok(delivJs.indexOf("$('destinationForm').addEventListener('submit'") < delivJs.indexOf('void init();'));
    assert.ok(delivJs.indexOf("$('jobsFilterForm').addEventListener('submit'") < delivJs.indexOf('void init();'));
    assert.ok(formJs.indexOf("$('formDeliveryForm').addEventListener('submit'") < formJs.indexOf('void init();'));
  });
});

for (const backend of batchBackends()) {
  describe(`Pluggable Delivery E2E (${backend.name})`, () => {
    let store;
    let repo;
    let registry;
    let tmpFormsDir;
    let outDir;
    let server;
    let base;
    let adminC;
    let pilotC;
    let adminUser;
    let pilotUser;
    let sentEmails;
    let webhookRequests;
    let webhookNextResponse;
    let deliveryService;
    let nowDate;

    before(async () => {
      tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-deliv-forms-'));
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-deliv-out-'));
      cpSync(REAL_FORMS_DIR, tmpFormsDir, { recursive: true });

      const blankTemplate = await makeBlankPdf();
      mkdirSync(path.join(tmpFormsDir, 'single-stage-delivery'));
      writeFileSync(path.join(tmpFormsDir, 'single-stage-delivery', 'template.pdf'), blankTemplate);
      writeFileSync(
        path.join(tmpFormsDir, 'single-stage-delivery', 'form.json'),
        JSON.stringify({
          id: 'single-stage-delivery',
          title: 'Single-Stage Delivery Form',
          version: 1,
          template: 'template.pdf',
          retainPdf: true,
          signing: { field: 'pilot_sig', intent: 'I confirm this single-stage record.' },
          serial: { prefix: 'DLV-', padding: 4, startNumber: 1, stamp: { page: 0, rect: [400, 740, 160, 30] } },
          email: { subject: 'Single {serial}', body: 'Single-stage form {serial}', filename: 'single-{serial}.pdf' },
          fields: [
            { name: 'inspector', label: 'Inspector', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [50, 700, 200, 14], required: true },
            { name: 'pilot_sig', label: 'Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [50, 650, 120, 30] },
          ],
        }),
      );

      mkdirSync(path.join(tmpFormsDir, 'two-stage-delivery'));
      writeFileSync(path.join(tmpFormsDir, 'two-stage-delivery', 'template.pdf'), blankTemplate);
      writeFileSync(
        path.join(tmpFormsDir, 'two-stage-delivery', 'form.json'),
        JSON.stringify({
          id: 'two-stage-delivery',
          title: 'Two-Stage Delivery Form',
          version: 1,
          template: 'template.pdf',
          retainPdf: true,
          email: { subject: 'StageDone {note}', body: 'Two-stage form', filename: 'two-stage-{note}.pdf' },
          fields: [
            { name: 'note', label: 'Note', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [50, 700, 200, 14], required: true },
            { name: 's1_sig', label: 'Sig 1', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [50, 650, 120, 30] },
            { name: 's2_sig', label: 'Sig 2', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [50, 600, 120, 30] },
          ],
          stages: [
            { id: 'one', title: 'Stage 1', fields: ['note', 's1_sig'], signature: 's1_sig', roles: ['pilot', 'admin'] },
            { id: 'two', title: 'Stage 2', fields: ['s2_sig'], signature: 's2_sig', roles: ['admin', 'pilot'] },
          ],
        }),
      );

      store = backend.create();
      repo = await store.open();
      registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: true });

      adminUser = await seedMfaAdmin(repo, { email: 'deliv-admin@example.com', displayName: 'Deliv Admin', pin: '1234' });
      pilotUser = await seedUser(repo, { email: 'deliv-pilot@example.com', displayName: 'Deliv Pilot', role: 'pilot', pin: '1234' });

      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: '0',
        MAIL_FROM: 'noreply@example.com',
        MAIL_PROVIDER: 'postmark',
        POSTMARK_SERVER_TOKEN: 'pm-test-token',
        POSTMARK_MESSAGE_STREAM: 'outbound',
        OUT_DIR: outDir,
        WEBHOOK_ALLOW_PRIVATE_URLS: '0',
        DELIVERY_WORKER_ENABLED: '0',
        DELIVERY_MAX_ATTEMPTS: '3',
        DELIVERY_DOWNLOAD_TTL_MINUTES: '15',
      });

      sentEmails = [];
      webhookRequests = [];
      webhookNextResponse = () => ({ status: 200, body: 'ok', headers: { 'x-request-id': 'req-ok-1' } });
      nowDate = new Date(Date.now() + 5000);

      const send = async (_cfg, msg) => {
        sentEmails.push(msg);
        return { id: `pm-${sentEmails.length}` };
      };

      const fetchImpl = async (url, init) => {
        const next = webhookNextResponse(url, init);
        if (next instanceof Error) throw next;
        const headers = new Map(Object.entries(next.headers || {}));
        webhookRequests.push({
          url,
          headers: Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v])),
          rawBody: init.body,
          json: JSON.parse(init.body),
        });
        return {
          ok: next.status >= 200 && next.status < 300,
          status: next.status,
          headers: { get: (k) => headers.get(k.toLowerCase()) || null },
          text: async () => next.body || '',
          body: { cancel: async () => {} },
        };
      };

      deliveryService = createDeliveryService({
        repo,
        registry,
        config,
        send,
        fetchImpl,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        logger: silentLogger,
        now: () => nowDate,
      });

      server = createServer({ config, registry, repo, send, deliveryService, fetchImpl, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      base = `http://127.0.0.1:${server.address().port}`;
      adminC = createAuthClient(base);
      pilotC = createAuthClient(base);
      await loginAdminWithMfa(adminC, adminUser.email, 'admin-long-passphrase', adminUser.mfaSecret);
      await pilotC.login(pilotUser.email, 'long-test-passphrase');
    });

    after(async () => {
      if (server) await new Promise((r) => server.close(r));
      await repo?.close?.();
      await store?.dispose?.();
      rmSync(tmpFormsDir, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    });

    it('enforces Admin MFA/CSRF, encrypts webhook secrets at rest, and runs test deliveries', async () => {
      const noMfaRes = await pilotC.get('/api/admin/delivery/destinations');
      assert.equal(noMfaRes.status, 403);

      const tokRes = await adminC.post('/api/admin/tokens', { userId: pilotUser.id, name: 'ro', scopes: ['forms:read'] });
      assert.equal(tokRes.status, 201);
      const { token } = await tokRes.json();
      const bearerRes = await fetch(`${base}/api/admin/delivery/destinations`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(bearerRes.status, 403);

      // Blocked SSRF URL rejected at create time
      const ssrfRes = await adminC.post('/api/admin/delivery/destinations', {
        name: 'Bad SSRF',
        adapter: 'webhook',
        scopeType: 'org',
        events: ['form.signed'],
        config: { url: 'http://127.0.0.1:8080/hook' },
      });
      assert.equal(ssrfRes.status, 400);

      // Create Email org destination
      const emailRes = await adminC.post('/api/admin/delivery/destinations', {
        name: 'Ops Email',
        adapter: 'email',
        scopeType: 'org',
        events: ['form.signed', 'batch.completed'],
        config: { to: ['ops@example.com'], subjectPrefix: '[TEST]' },
      });
      assert.equal(emailRes.status, 201);
      const { destination: emailDest } = await emailRes.json();

      // Create Form Webhook destination
      const hookRes = await adminC.post('/api/admin/delivery/destinations', {
        name: 'Single Form Webhook',
        adapter: 'webhook',
        scopeType: 'form',
        formId: 'single-stage-delivery',
        events: ['form.signed'],
        config: { url: 'https://hooks.example.com/single' },
      });
      assert.equal(hookRes.status, 201);
      const { destination: hookDest, signingSecret: initialSecret } = await hookRes.json();
      assert.match(initialSecret, /^whsec_/);
      assert.equal(hookDest.hasSecret, true);

      // Raw secret never stored in plaintext in DB or returned by GET list
      const rawDbRows = await repo._raw('SELECT secret_encrypted FROM delivery_destinations WHERE id = ' + hookDest.id);
      assert.ok(rawDbRows[0].secret_encrypted.startsWith('v1:'));
      assert.ok(!rawDbRows[0].secret_encrypted.includes(initialSecret));

      const listRes = await adminC.get('/api/admin/delivery/destinations');
      assert.equal(listRes.status, 200);
      const listBody = await listRes.json();
      assert.equal(listBody.destinations.some((d) => d.id === hookDest.id && d.hasSecret && !d.signingSecret), true);

      // Rotate webhook secret
      const rotRes = await adminC.post(`/api/admin/delivery/destinations/${hookDest.id}/rotate-secret`, {});
      assert.equal(rotRes.status, 200);
      const { signingSecret: rotatedSecret } = await rotRes.json();
      assert.notEqual(rotatedSecret, initialSecret);

      // One-click test delivery on webhook + email
      const testHookRes = await adminC.post(`/api/admin/delivery/destinations/${hookDest.id}/test`, {});
      assert.equal(testHookRes.status, 200);
      const { job: testJob } = await testHookRes.json();
      assert.equal(testJob.status, 'succeeded');
      assert.equal(testJob.responseStatus, 200);
      assert.equal(webhookRequests.length, 1);
      assert.equal(webhookRequests[0].headers['x-r4f-event'], 'delivery.test');
      assert.equal(
        verifyWebhookSignature(webhookRequests[0].rawBody, webhookRequests[0].headers['x-r4f-signature'], rotatedSecret, {
          nowSec: Math.floor(nowDate.getTime() / 1000),
        }),
        true,
      );

      // Clean up this test's email dest before next test adds its own scoped ones
      await adminC.req('DELETE', `/api/admin/delivery/destinations/${emailDest.id}`);
      await adminC.req('DELETE', `/api/admin/delivery/destinations/${hookDest.id}`);
    });

    it('dispatches form.signed for single-stage and multi-stage submissions with signed webhook + short-lived PDF download + retry/dead recovery', async () => {
      sentEmails.length = 0;
      webhookRequests.length = 0;

      // Create org-wide email + single-stage-delivery webhook
      const orgMailRes = await adminC.post('/api/admin/delivery/destinations', {
        name: 'Records Email',
        adapter: 'email',
        scopeType: 'org',
        events: ['form.signed', 'batch.completed'],
        config: { to: ['records@example.com'], subjectPrefix: '[REC]' },
      });
      assert.equal(orgMailRes.status, 201);

      const hookRes = await adminC.post('/api/admin/delivery/destinations', {
        name: 'Single Stream',
        adapter: 'webhook',
        scopeType: 'form',
        formId: 'single-stage-delivery',
        events: ['form.signed'],
        config: { url: 'https://hooks.example.com/intake' },
      });
      assert.equal(hookRes.status, 201);
      const { signingSecret } = await hookRes.json();

      // 1) Single-stage form.signed (ad-hoc 'to' left blank; configured destinations still fire asynchronously)
      const subRes = await pilotC.post('/api/forms/single-stage-delivery/submit', {
        values: { inspector: 'A. Inspector', pilot_sig: fakeSignaturePng() },
        intentConfirmed: true,
        to: '',
      });
      assert.equal(subRes.status, 200);
      const subBody = await subRes.json();
      assert.ok(subBody.submissionId);
      assert.equal(subBody.serial, 'DLV-0001');

      // Process outbox
      const processed = await deliveryService.processDueJobs();
      assert.equal(processed.length, 2);
      assert.equal(processed.every((j) => j.status === 'succeeded'), true);

      assert.equal(sentEmails.length, 1);
      assert.match(sentEmails[0].subject, /^\[REC\]/);
      assert.equal(sentEmails[0].attachments.length, 1);
      assert.equal(sentEmails[0].attachments[0].contentType, 'application/pdf');
      assert.equal(sha256(sentEmails[0].attachments[0].content), subBody.pdfSha256);

      assert.equal(webhookRequests.length, 1);
      const wh = webhookRequests[0];
      assert.equal(wh.json.event, 'form.signed');
      assert.equal(wh.json.submission.id, subBody.submissionId);
      assert.equal(wh.json.submission.serial, 'DLV-0001');
      assert.equal(wh.json.submission.values.inspector, 'A. Inspector');
      assert.equal(wh.json.pdf.sha256, subBody.pdfSha256);
      assert.equal(
        verifyWebhookSignature(wh.rawBody, wh.headers['x-r4f-signature'], signingSecret, {
          nowSec: Math.floor(nowDate.getTime() / 1000),
        }),
        true,
      );

      // Download signed PDF via short-lived token URL
      const dlUrl = new URL(wh.json.pdf.downloadUrl);
      const dlRes = await fetch(`${base}${dlUrl.pathname}`);
      assert.equal(dlRes.status, 200);
      const dlBytes = Buffer.from(await dlRes.arrayBuffer());
      assert.equal(sha256(dlBytes), subBody.pdfSha256);

      // Expired or invalid download token returns 404
      const badDl = await fetch(`${base}/api/delivery/download/invalid_token_value_that_does_not_exist_1234`);
      assert.equal(badDl.status, 404);

      // Expire the token time and verify expired token returns 404
      nowDate = new Date(nowDate.getTime() + 20 * 60_000);
      const expiredDl = await fetch(`${base}${dlUrl.pathname}`);
      assert.equal(expiredDl.status, 404);

      // 2) Multi-stage form.signed fires ONLY when final stage reachesEnd === true
      sentEmails.length = 0;
      const draftRes = await pilotC.post('/api/forms/two-stage-delivery/instances', {
        values: { note: 'Check-1' },
      });
      assert.equal(draftRes.status, 201);
      const { instance } = await draftRes.json();

      const s1Res = await pilotC.post(`/api/forms/two-stage-delivery/instances/${instance.id}/stages/one/sign`, {
        values: { note: 'Check-1', s1_sig: fakeSignaturePng() },
      });
      assert.equal(s1Res.status, 200);
      assert.equal((await deliveryService.processDueJobs()).length, 0);

      const s2Res = await pilotC.post(`/api/forms/two-stage-delivery/instances/${instance.id}/stages/two/sign`, {
        values: { s2_sig: fakeSignaturePng() },
      });
      assert.equal(s2Res.status, 200);
      const stageOut = await deliveryService.processDueJobs();
      assert.equal(stageOut.length, 1);
      assert.equal(stageOut[0].eventType, 'form.signed');
      assert.equal(sentEmails.length, 1);

      // 3) Retry & dead-letter flow: 503 retry -> 400 dead -> manual Admin retry -> 200 succeeded
      webhookNextResponse = () => ({ status: 503, body: 'upstream busy' });
      const failSubRes = await pilotC.post('/api/forms/single-stage-delivery/submit', {
        values: { inspector: 'B. Retry', pilot_sig: fakeSignaturePng() },
        intentConfirmed: true,
        to: '',
      });
      assert.equal(failSubRes.status, 200);
      const firstRun = await deliveryService.processDueJobs();
      const whFail = firstRun.find((j) => j.adapter === 'webhook');
      assert.equal(whFail.status, 'failed');
      assert.equal(whFail.responseStatus, 503);

      // Advance clock past backoff (30s) and return permanent 400
      nowDate = new Date(nowDate.getTime() + 60_000);
      webhookNextResponse = () => ({ status: 400, body: 'bad payload schema' });
      const secondRun = await deliveryService.processDueJobs();
      assert.equal(secondRun[0].id, whFail.id);
      assert.equal(secondRun[0].status, 'dead');
      assert.equal(secondRun[0].responseStatus, 400);

      // Admin manually retries dead job -> succeeds
      webhookNextResponse = () => ({ status: 202, body: 'accepted' });
      const retryRes = await adminC.post(`/api/admin/delivery/jobs/${whFail.id}/retry`, {});
      assert.equal(retryRes.status, 200);
      const retryRun = await deliveryService.processDueJobs();
      assert.equal(retryRun[0].id, whFail.id);
      assert.equal(retryRun[0].status, 'succeeded');
      assert.equal(retryRun[0].responseStatus, 202);
    });

    it('dispatches batch.completed on explicit completion, locks batch, supports ZIP downloadUrl & Re-deliver, and keeps clean audit chain', async () => {
      webhookRequests.length = 0;
      sentEmails.length = 0;

      const batchHookRes = await adminC.post('/api/admin/delivery/destinations', {
        name: 'Batch Archive Hook',
        adapter: 'webhook',
        scopeType: 'batch',
        events: ['batch.completed'],
        config: { url: 'https://hooks.example.com/batch' },
      });
      assert.equal(batchHookRes.status, 201);
      const { signingSecret: batchSecret } = await batchHookRes.json();

      // Create and sign a batch document
      const createBatchRes = await pilotC.post('/api/batch/batches', { timezone: 'UTC' });
      assert.equal(createBatchRes.status, 201);
      const { batch } = await createBatchRes.json();

      const blankPdf = await makeBlankPdf();
      const uploadRes = await pilotC.req('POST', `/api/batch/batches/${batch.id}/documents?name=duty-1.pdf`, {
        headers: { 'Content-Type': 'application/pdf' },
        body: blankPdf,
      });
      assert.equal(uploadRes.status, 201);
      const { document: doc1 } = await uploadRes.json();

      const sigRes = await pilotC.put(`/api/batch/batches/${batch.id}/signature`, {
        signerName: 'Deliv Pilot',
        signature: fakeSignaturePng(),
        saveToProfile: false,
      });
      assert.equal(sigRes.status, 200);

      const signRes = await pilotC.post(`/api/batch/batches/${batch.id}/documents/${doc1.id}/sign`, {
        pin: '1234',
        intentConfirmed: true,
        placement: { page: 0, anchor: 'start', x: 0.1, y: 0.1, w: 0.2, h: 0.1 },
      });
      assert.equal(signRes.status, 200);

      // Complete & deliver batch
      const completeRes = await pilotC.post(`/api/batch/batches/${batch.id}/complete`, {});
      assert.equal(completeRes.status, 200);
      const completeBody = await completeRes.json();
      assert.ok(completeBody.batch.completedAt);
      assert.ok(completeBody.deliveries.length >= 2); // org email + batch webhook

      // Completed batch refuses new uploads with 409 batch_completed
      const lockedUpload = await pilotC.req('POST', `/api/batch/batches/${batch.id}/documents?name=duty-2.pdf`, {
        headers: { 'Content-Type': 'application/pdf' },
        body: blankPdf,
      });
      assert.equal(lockedUpload.status, 409);
      assert.equal((await lockedUpload.json()).code, 'batch_completed');

      const out = await deliveryService.processDueJobs();
      assert.equal(out.every((j) => j.status === 'succeeded'), true);

      // Email received ZIP + manifest.csv attachment
      assert.equal(sentEmails.length, 1);
      assert.equal(sentEmails[0].attachments.length, 2);
      assert.equal(sentEmails[0].attachments[0].contentType, 'application/zip');
      assert.equal(sentEmails[0].attachments[1].contentType, 'text/csv; charset=utf-8');

      // Webhook received batch.completed payload + working ZIP downloadUrl
      assert.equal(webhookRequests.length, 1);
      const wh = webhookRequests[0];
      assert.equal(wh.json.event, 'batch.completed');
      assert.equal(wh.json.batch.id, batch.id);
      assert.match(wh.json.manifestCsv, /DA-0001_duty-1\.pdf/);
      assert.equal(
        verifyWebhookSignature(wh.rawBody, wh.headers['x-r4f-signature'], batchSecret, {
          nowSec: Math.floor(nowDate.getTime() / 1000),
        }),
        true,
      );

      const zipUrl = new URL(wh.json.zip.downloadUrl);
      const zipRes = await fetch(`${base}${zipUrl.pathname}`);
      assert.equal(zipRes.status, 200);
      assert.equal(sha256(Buffer.from(await zipRes.arrayBuffer())), wh.json.zip.sha256);

      // Re-deliver creates a fresh delivery run
      const redeliverRes = await pilotC.post(`/api/batch/batches/${batch.id}/deliver`, {});
      assert.equal(redeliverRes.status, 200);
      const redeliverJobs = await deliveryService.processDueJobs();
      assert.equal(redeliverJobs.every((j) => j.status === 'succeeded'), true);

      // Audit chain integrity and zero secret/email leakage
      const auditReport = await repo.verifyAuditChain();
      assert.equal(auditReport.ok, true);
      const rawAudit = await repo._raw('SELECT details FROM audit_log');
      const auditBlob = JSON.stringify(rawAudit);
      assert.ok(!auditBlob.includes('whsec_'));
      assert.ok(!auditBlob.includes('records@example.com'));
      assert.ok(!auditBlob.includes('ops@example.com'));
    });
  });
}
