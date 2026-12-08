import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { sha256 } from '../src/storage/repository.js';
import { batchBackends } from './batch/backends.js';
import { cdcValues, form1Values } from './fixtures/values.js';
import { createAuthClient, seedUser, silentLogger } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

for (const backend of batchBackends()) {
  describe(`immutable PDF retention & /records API (${backend.name})`, () => {
    const p = (i) => (backend.name === 'postgres' ? `$${i}` : '?');
    let store;
    let repo;
    let authService;
    let server;
    let base;
    let outDir;
    let pilot;
    let viewer;
    let admin;
    let recordsToken;
    let formsToken;
    let form1Sub;
    let form1Out;
    let cdcSub;

    before(async () => {
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-records-'));
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      const config = { ...loadConfig({ DRY_RUN: '1' }), outDir };
      authService = createAuthService({ repo, config });
      admin = await seedUser(repo, { email: 'admin@example.com', displayName: 'Chief Pilot', role: 'admin', password: 'admin-long-passphrase', pin: '1234' });
      pilot = await seedUser(repo, { email: 'pilot@example.com', displayName: 'Line Pilot', role: 'pilot', password: 'pilot-long-passphrase', pin: '5678' });
      viewer = await seedUser(repo, { email: 'viewer@example.com', displayName: 'Inspector', role: 'viewer', password: 'viewer-long-passphrase' });
      recordsToken = (await authService.createApiToken({ userId: viewer.id, name: 'Records Auditor', scopes: ['records:read'], actorUserId: admin.id })).token;
      formsToken = (await authService.createApiToken({ userId: viewer.id, name: 'Forms Reader', scopes: ['forms:read'], actorUserId: admin.id })).token;

      server = createServer({ config, registry, repo, authService, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;

      const pilotClient = createAuthClient(base);
      assert.equal((await pilotClient.login(pilot.email, 'pilot-long-passphrase')).status, 200);

      // Submit Tech Log Form 1 (retainPdf: true)
      const f1Res = await pilotClient.post('/api/forms/tech-log-form1/submit', {
        values: form1Values(),
        to: 'ops@example.com',
        pin: '5678',
        intentConfirmed: true,
      });
      assert.equal(f1Res.status, 200);
      form1Out = await f1Res.json();
      form1Sub = await repo.getSubmission(form1Out.submissionId);

      // Submit CDC Attachment A (retainPdf: false)
      const cdcRes = await pilotClient.post('/api/forms/cdc-attachment-a/submit', {
        values: cdcValues(),
        to: '',
      });
      assert.equal(cdcRes.status, 200);
      const cdcOut = await cdcRes.json();
      cdcSub = await repo.getSubmission(cdcOut.submissionId);
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
      rmSync(outDir, { recursive: true, force: true });
    });

    it('retains stamped signed PDF for tech-log-form1 and omits PDF bytes for cdc-attachment-a', async () => {
      assert.equal(form1Sub.hasPdf, true);
      assert.equal(form1Sub.pdfSha256, form1Out.pdfSha256);
      const retained = await repo.getSubmissionPdf(form1Sub.id);
      assert.ok(retained);
      assert.equal(sha256(retained), form1Out.pdfSha256);
      assert.deepEqual(retained, Buffer.from(form1Out.pdfBase64, 'base64'));

      assert.equal(cdcSub.hasPdf, false);
      assert.equal(cdcSub.pdfSha256.length, 64);
      assert.equal(await repo.getSubmissionPdf(cdcSub.id), null);
    });

    it('enforces auth & scopes on /api/records and supports filtering, detail, and audited PDF downloads', async () => {
      const anon = createAuthClient(base);
      assert.equal((await anon.get('/api/records')).status, 401);
      assert.equal((await anon.get(`/api/records/${form1Sub.id}`)).status, 401);
      assert.equal((await anon.get(`/api/records/${form1Sub.id}/pdf`)).status, 401);

      // Token without records:read is refused
      assert.equal((await anon.get('/api/records', { bearer: formsToken })).status, 403);
      assert.equal((await anon.get(`/api/records/${form1Sub.id}/pdf`, { bearer: formsToken })).status, 403);

      // Viewer session and records:read Bearer token can list, inspect, and download PDFs
      const viewerClient = createAuthClient(base);
      assert.equal((await viewerClient.login(viewer.email, 'viewer-long-passphrase')).status, 200);

      const listRes = await viewerClient.get('/api/records?tail=n123ab&formId=tech-log-form1&serial=3AB');
      assert.equal(listRes.status, 200);
      const listBody = await listRes.json();
      assert.equal(listBody.records.length, 1);
      assert.equal(listBody.records[0].id, form1Sub.id);
      assert.equal(listBody.records[0].serial, '3AB 000001');
      assert.equal(listBody.records[0].serialStatus, 'issued');
      assert.equal(listBody.records[0].serialScope, 'N123AB');
      assert.equal(listBody.records[0].serialNumber, 1);
      assert.equal(listBody.records[0].serialVoidReason, null);
      assert.equal(listBody.records[0].serialVoidedAt, null);
      assert.equal(listBody.records[0].hasPdf, true);
      assert.equal('data' in listBody.records[0], false);

      // Invalid status/date filters return 400
      assert.equal((await viewerClient.get('/api/records?status=bogus')).status, 400);
      assert.equal((await viewerClient.get('/api/records?from=2026-02-30')).status, 400);

      // Valid date filter matches today's records
      const todayUtc = new Date().toISOString().slice(0, 10);
      const dated = await (await viewerClient.get(`/api/records?from=${todayUtc}&to=${todayUtc}`)).json();
      assert.equal(dated.records.length, 2);

      // Detail endpoint
      const detailRes = await viewerClient.get(`/api/records/${form1Sub.id}`);
      assert.equal(detailRes.status, 200);
      const detail = await detailRes.json();
      assert.equal(detail.record.id, form1Sub.id);
      assert.equal(detail.record.serialScope, 'N123AB');
      assert.equal(detail.record.serialNumber, 1);
      assert.equal(detail.record.signerName, 'Line Pilot');
      assert.match(detail.record.signatureIntent, /certify/);
      assert.ok(detail.audit.some((a) => a.action === 'submission.dry_run'));

      assert.equal((await viewerClient.get('/api/records/999999')).status, 404);
      assert.equal((await viewerClient.get(`/api/records/${cdcSub.id}/pdf`)).status, 404);

      // Download via records:read token verifies SHA-256, sets header, and audits download
      const pdfRes = await anon.get(`/api/records/${form1Sub.id}/pdf`, { bearer: recordsToken });
      assert.equal(pdfRes.status, 200);
      assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
      assert.equal(pdfRes.headers.get('x-pdf-sha256'), form1Out.pdfSha256);
      assert.match(pdfRes.headers.get('content-disposition'), /^attachment; filename="tech-log-form1-N123AB-3AB-000001-record-/);
      const downloaded = Buffer.from(await pdfRes.arrayBuffer());
      assert.equal(sha256(downloaded), form1Out.pdfSha256);

      const postAudit = await repo.listAudit({ entityType: 'submission', entityId: form1Sub.id });
      const dlAudit = postAudit.find((a) => a.action === 'record.pdf.download');
      assert.ok(dlAudit);
      assert.equal(dlAudit.actorUserId, viewer.id);
      assert.equal(dlAudit.details.via, 'api-token');
      assert.equal((await repo.verifyAuditChain()).ok, true);
    });

    it('serves /records/ page with CSP and no-store', async () => {
      const res = await fetch(`${base}/records/`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.match(await res.text(), /Signed Records/);
    });

    it('fails closed (500) if retained PDF bytes no longer match stored pdf_sha256', async () => {
      if (repo.dialect === 'postgres') {
        await repo._raw('ALTER TABLE submissions DISABLE TRIGGER submissions_pdf_immutable');
      } else {
        await repo._raw('DROP TRIGGER submissions_pdf_immutable');
      }
      await repo._raw(`UPDATE submissions SET signed_pdf = ${p(1)} WHERE id = ${p(2)}`, [Buffer.from('corrupted-pdf-bytes'), form1Sub.id]);

      const adminClient = createAuthClient(base);
      assert.equal((await adminClient.login(admin.email, 'admin-long-passphrase')).status, 200);
      const res = await adminClient.get(`/api/records/${form1Sub.id}/pdf`);
      assert.equal(res.status, 500);
      const body = await res.json();
      assert.match(body.error, /integrity check/i);
    });
  });
}
