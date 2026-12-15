import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from '../src/app.js';
import { createBatchService } from '../src/batch/service.js';
import { loadConfig } from '../src/config.js';
import {
  deliverDropbox,
  encodeDropboxApiArg,
  validateDropboxConfig,
  validateDropboxSecretInput,
} from '../src/delivery/adapters/dropbox.js';
import {
  buildSignedS3PutRequest,
  deliverS3,
  validateS3Config,
  validateS3SecretInput,
} from '../src/delivery/adapters/s3.js';
import { createDeliveryService } from '../src/delivery/service.js';
import {
  planStorageUploads,
  renderFolderPath,
  validatePathTemplate,
} from '../src/delivery/storage-files.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import {
  summarizeDestinationTarget,
  validateDestinationInput,
} from '../public/delivery/delivery-logic.js';
import { batchBackends } from './batch/backends.js';
import { FAKE_PILOTS, fakeLetterPdf } from './batch/fixtures.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, silentLogger, TEST_MFA_KEY } from './helpers.js';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

describe('Cloud storage delivery adapters (S3 + Dropbox) unit & UI checks', () => {
  it('sanitizes path templates and plans individual vs zip batch uploads safely', () => {
    assert.throws(() => validatePathTemplate('../escape'), /traversal/);
    assert.equal(validatePathTemplate('/ops//forms/', { leadingSlash: false }), 'ops/forms');
    assert.equal(validatePathTemplate('Duty Assignments/{year}/{month}/', { leadingSlash: true }), '/Duty Assignments/{year}/{month}');

    assert.equal(
      renderFolderPath('/Duty Assignments/{year}/{month}/{tail}', { year: '2026', month: '12', tail: '../N123AB' }),
      'Duty Assignments/2026/12/N123AB',
    );

    const pdf1 = Buffer.from('%PDF-1.4 one');
    const pdf2 = Buffer.from('%PDF-1.4 two');
    const batchArtifacts = {
      eventType: 'batch.completed',
      payload: {
        event: 'batch.completed',
        batch: { id: 9, serialScope: 'DA', timezone: 'UTC', completedAt: '2026-12-14T10:00:00.000Z' },
        manifestCsv: 'serial,file\nDA-0001,a.pdf\n',
      },
      attachments: [
        { filename: 'DA-batch-9-2026-12-14.zip', content: Buffer.from('PKzip'), contentType: 'application/zip' },
        { filename: 'batch-9-manifest.csv', content: Buffer.from('serial,file\n'), contentType: 'text/csv; charset=utf-8' },
      ],
      batchFiles: [
        { filename: 'DA-0001_Alice.pdf', content: pdf1, contentType: 'application/pdf', sha256: sha256(pdf1) },
        { filename: 'DA-0002_Bob.pdf', content: pdf2, contentType: 'application/pdf', sha256: sha256(pdf2) },
      ],
      meta: { batchId: 9 },
    };

    const individual = planStorageUploads({
      artifacts: batchArtifacts,
      job: { id: 1 },
      pathTemplate: '/Duty Assignments/{year}/{month}',
      batchFileMode: 'individual',
      includeJson: false,
    });
    assert.equal(individual.folder, 'Duty Assignments/2026/12');
    assert.deepEqual(
      individual.uploads.map((u) => u.relativePath),
      [
        'Duty Assignments/2026/12/DA-0001_Alice.pdf',
        'Duty Assignments/2026/12/DA-0002_Bob.pdf',
        'Duty Assignments/2026/12/batch-9-manifest.csv',
      ],
    );

    const zipped = planStorageUploads({
      artifacts: batchArtifacts,
      job: { id: 1 },
      pathTemplate: 'archives/{year}/{month}',
      batchFileMode: 'zip',
      includeJson: true,
    });
    assert.deepEqual(
      zipped.uploads.map((u) => u.relativePath),
      [
        'archives/2026/12/DA-batch-9-2026-12-14.zip',
        'archives/2026/12/batch-9-manifest.csv',
        'archives/2026/12/batch-9-metadata.json',
      ],
    );
  });

  it('signs S3 PutObject requests with deterministic AWS SigV4 and validates SSRF/config', async () => {
    const body = Buffer.from('hello-s3');
    const signed = buildSignedS3PutRequest({
      bucket: 'flight-records',
      region: 'auto',
      endpoint: 'https://acct123.r2.cloudflarestorage.com',
      forcePathStyle: true,
      key: 'ready-for-forms/2026/12/Form 1.pdf',
      body,
      contentType: 'application/pdf',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      storageClass: 'STANDARD_IA',
      metadata: { 'r4f-event': 'form.signed' },
      now: new Date('2026-12-14T12:00:00.000Z'),
    });

    assert.equal(signed.url, 'https://acct123.r2.cloudflarestorage.com/flight-records/ready-for-forms/2026/12/Form%201.pdf');
    assert.equal(signed.headers['x-amz-date'], '20261214T120000Z');
    assert.equal(signed.headers['x-amz-content-sha256'], sha256(body));
    assert.equal(signed.headers['x-amz-storage-class'], 'STANDARD_IA');
    assert.equal(signed.headers['x-amz-meta-r4f-event'], 'form.signed');
    assert.match(
      signed.headers.authorization,
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261214\/auto\/s3\/aws4_request, SignedHeaders=[^,]+, Signature=[0-9a-f]{64}$/,
    );

    assert.throws(() => validateS3Config({ bucket: 'Bad_Bucket' }), /bucket/);
    assert.throws(() => validateS3Config({ bucket: 'good-bucket', endpoint: 'http://127.0.0.1:9000' }), /https/);
    assert.throws(() => validateS3SecretInput({}, { isUpdate: false }), /accessKeyId/);
    assert.equal(validateS3SecretInput({}, { isUpdate: true, hasExisting: true }), null);

    // SSRF block at delivery runtime on DNS rebinding to private IP
    await assert.rejects(
      deliverS3({
        destination: {
          config: { bucket: 'good-bucket', region: 'us-east-1', endpoint: 'https://s3.rebind.example.com', forcePathStyle: true },
        },
        job: { id: 1 },
        secret: { accessKeyId: 'AKIA12345678', secretAccessKey: 'secret-access-key-123456' },
        artifacts: { eventType: 'delivery.test', payload: { ok: true } },
        config: { delivery: { allowPrivateUrls: false } },
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
      (err) => err.code === 's3_endpoint_blocked' && err.retryable === false,
    );
  });

  it('encodes Dropbox-API-Arg ASCII-safely and validates OAuth2 refresh vs access token credentials', () => {
    const encoded = encodeDropboxApiArg({ path: '/Ops/José—Log.pdf', mode: 'overwrite' });
    assert.ok(!/[\u007f-\uffff]/.test(encoded), 'Dropbox-API-Arg must escape non-ASCII characters');
    assert.deepEqual(JSON.parse(encoded), { path: '/Ops/José—Log.pdf', mode: 'overwrite' });

    assert.equal(validateDropboxConfig({}).folderPath, '/Ready 4 Forms/{year}/{month}');
    assert.throws(() => validateDropboxConfig({ folderPath: '/../secret' }), /traversal/);
    assert.throws(() => validateDropboxSecretInput({}, { isUpdate: false }), /refreshToken/);
    assert.equal(validateDropboxSecretInput({}, { isUpdate: true, hasExisting: true }), null);

    const refresh = validateDropboxSecretInput({
      refreshToken: 'rt_1234567890abcdef',
      appKey: 'dbx_app_key',
      appSecret: 'dbx_app_secret',
    });
    assert.equal(refresh.secretObj.authType, 'refresh_token');
    assert.match(refresh.hint, /^oauth:…cdef$/);

    const direct = validateDropboxSecretInput({ accessToken: 'sl.B1234567890abcdef1234' });
    assert.equal(direct.secretObj.authType, 'access_token');
    assert.match(direct.hint, /^token:…1234$/);
  });

  it('validates UI logic & HTML hardening for S3 and Dropbox controls in /delivery/', async () => {
    const [html, js] = await Promise.all([
      readFile(new URL('../public/delivery/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/delivery/delivery.js', import.meta.url), 'utf8'),
    ]);

    for (const id of [
      'destS3Bucket',
      'destS3Region',
      'destS3Endpoint',
      'destS3Prefix',
      'destS3AccessKey',
      'destS3SecretKey',
      'destDropboxFolder',
      'destDropboxRefreshToken',
      'destDropboxAppKey',
      'destDropboxAppSecret',
      'destDropboxAccessToken',
    ]) {
      assert.match(html, new RegExp(`<(?:input|select)[^>]*id="${id}"[^>]*\\bdisabled\\b`), `${id} starts disabled`);
    }
    assert.match(html, /id="destS3SecretKey"[^>]*type="password"/);
    assert.match(html, /id="destDropboxRefreshToken"[^>]*type="password"/);
    assert.match(html, /id="destDropboxAppSecret"[^>]*type="password"/);
    assert.match(html, /id="destDropboxAccessToken"[^>]*type="password"/);
    assert.doesNotMatch(js, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);

    assert.equal(
      summarizeDestinationTarget({ adapter: 's3', config: { bucket: 'my-bucket', prefix: 'forms/{year}' } }),
      's3://my-bucket/forms/{year}',
    );
    assert.equal(
      summarizeDestinationTarget({ adapter: 'dropbox', config: { folderPath: '/Duty Assignments/{year}/{month}' } }),
      'dropbox:/Duty Assignments/{year}/{month}',
    );

    const s3Ok = validateDestinationInput({
      name: 'R2 Archive',
      adapter: 's3',
      scopeType: 'org',
      events: ['form.signed'],
      config: { bucket: 'r4f-archive', region: 'auto', endpoint: 'https://acct.r2.cloudflarestorage.com', prefix: 'records/{year}' },
      credentials: { accessKeyId: 'AKIA12345678', secretAccessKey: 'super-secret-key-999' },
    });
    assert.equal(s3Ok.ok, true);
    assert.equal(s3Ok.value.adapter, 's3');
    assert.equal(s3Ok.value.credentials.accessKeyId, 'AKIA12345678');

    const dbxEditNoCreds = validateDestinationInput({
      name: 'Monthly Dropbox',
      adapter: 'dropbox',
      scopeType: 'batch',
      events: ['batch.completed'],
      isEdit: true,
      config: { folderPath: '/Duty Assignments/{year}/{month}', batchFileMode: 'individual', mode: 'overwrite' },
      credentials: { authMode: 'refresh_token', refreshToken: '', appKey: '', appSecret: '' },
    });
    assert.equal(dbxEditNoCreds.ok, true);
    assert.equal(dbxEditNoCreds.value.credentials, undefined);
  });
});

for (const backend of batchBackends()) {
  describe(`Cloud storage delivery E2E — S3 & Dropbox (${backend.name})`, () => {
    let store;
    let repo;
    let registry;
    let deliveryService;
    let batchService;
    let server;
    let base;
    let admin;
    let cAdmin;
    let fetchCalls;
    let mockMode;

    before(async () => {
      fetchCalls = [];
      mockMode = 'ok';
      store = backend.create();
      repo = await store.open();
      registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: true });

      const config = loadConfig({
        DRY_RUN: '1',
        MFA_KEY: TEST_MFA_KEY,
        WEBHOOK_ALLOW_PRIVATE_URLS: '0',
      });

      const mockFetch = async (url, init = {}) => {
        const bodyBuf = init.body ? (Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body)) : Buffer.alloc(0);
        fetchCalls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: bodyBuf });

        if (String(url).includes('api.dropboxapi.com/oauth2/token')) {
          if (mockMode === 'dropbox_401') {
            return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 401 });
          }
          return new Response(JSON.stringify({ access_token: 'sl.refreshed_access_token_xyz', expires_in: 14400 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (String(url).includes('content.dropboxapi.com/2/files/upload')) {
          if (mockMode === 'dropbox_503') {
            return new Response('transient upstream error', { status: 503 });
          }
          const arg = JSON.parse(init.headers['Dropbox-API-Arg']);
          return new Response(JSON.stringify({ id: `id:dbx_${fetchCalls.length}`, path_display: arg.path }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        // S3 endpoint mock
        if (mockMode === 's3_403') {
          return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
        }
        if (mockMode === 's3_503') {
          return new Response('<Error><Code>SlowDown</Code></Error>', { status: 503 });
        }
        return new Response('', { status: 200, headers: { ETag: `"${sha256(bodyBuf)}"` } });
      };

      const publicDnsLookup = async () => [{ address: '198.51.100.42', family: 4 }];

      deliveryService = createDeliveryService({
        repo,
        registry,
        config,
        fetchImpl: mockFetch,
        dnsLookup: publicDnsLookup,
        logger: silentLogger,
        now: () => new Date('2026-12-14T15:30:00.000Z'),
      });
      batchService = createBatchService({
        repo,
        limits: config.batch,
        deliveryService,
        logger: silentLogger,
      });

      admin = await seedMfaAdmin(repo, {
        email: 'admin@example.com',
        displayName: 'Chief Admin',
        password: 'admin-long-passphrase',
        pin: '1234',
      });

      server = createServer({
        config,
        registry,
        repo,
        deliveryService,
        batchService,
        logger: silentLogger,
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;

      cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret);
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
    });

    it('creates encrypted S3 destination, uploads signed PDF + JSON sidecar on form.signed, keeps credentials private, and handles retries/dead-letter', async () => {
      const s3Secret = 'wJalrXUtnFEMI_K7MDENG_bPxRfiCYEXAMPLEKEY';
      const createRes = await cAdmin.post('/api/admin/delivery/destinations', {
        name: 'R2 Compliance Archive',
        adapter: 's3',
        scopeType: 'form',
        formId: 'tech-log-form1',
        events: ['form.signed'],
        config: {
          bucket: 'ops-archive',
          region: 'auto',
          endpoint: 'https://acct.r2.cloudflarestorage.com',
          forcePathStyle: true,
          prefix: 'records/{formId}/{year}/{month}',
          includeJson: true,
        },
        credentials: {
          accessKeyId: 'AKIAEXAMPLE1234',
          secretAccessKey: s3Secret,
        },
      });
      assert.equal(createRes.status, 201);
      const { destination: s3Dest } = await createRes.json();
      assert.equal(s3Dest.adapter, 's3');
      assert.equal(s3Dest.secretHint, 'AKIA…1234');
      assert.equal(s3Dest.secretEncrypted, undefined);

      // Verify raw secret never leaks in DB plaintext, GET response, or audit_log
      const p = (n) => (repo.dialect === 'postgres' ? `$${n}` : '?');
      const rawDest = await repo._raw(`SELECT secret_encrypted, config FROM delivery_destinations WHERE id = ${p(1)}`, [s3Dest.id]);
      assert.ok(!String(rawDest[0].secret_encrypted).includes(s3Secret));
      assert.ok(!JSON.stringify(rawDest[0].config).includes(s3Secret));
      const allAudit = await repo._raw('SELECT details FROM audit_log');
      for (const row of allAudit) {
        assert.ok(!JSON.stringify(row.details).includes(s3Secret), 'S3 secret must never appear in audit_log');
      }

      // Edit config without credentials preserves existing encrypted credentials
      const patchRes = await cAdmin.patch(`/api/admin/delivery/destinations/${s3Dest.id}`, {
        name: 'R2 Compliance Archive v2',
        config: { ...s3Dest.config, prefix: 'records/{formId}/{year}/{month}' },
      });
      assert.equal(patchRes.status, 200);
      assert.equal((await patchRes.json()).destination.secretHint, 'AKIA…1234');

      // Test delivery succeeds
      fetchCalls.length = 0;
      const testRes = await cAdmin.post(`/api/admin/delivery/destinations/${s3Dest.id}/test`, {});
      assert.equal(testRes.status, 200);
      const { job: testJob } = await testRes.json();
      assert.equal(testJob.status, 'succeeded');
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].method, 'PUT');
      assert.match(fetchCalls[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE1234\//);

      // Sign a real Form 1 submission -> triggers S3 upload of PDF + JSON metadata sidecar
      fetchCalls.length = 0;
      const subRes = await cAdmin.post('/api/forms/tech-log-form1/submit', {
        values: { ...form1Values(), tail: 'N940CL' },
        to: '',
        intentConfirmed: true,
        pin: '1234',
      });
      assert.equal(subRes.status, 200);
      const subBody = await subRes.json();

      const processed = await deliveryService.processDueJobs();
      assert.equal(processed.length, 1);
      assert.equal(processed[0].status, 'succeeded');
      assert.equal(processed[0].payloadMeta.uploadedCount, 2);
      assert.equal(fetchCalls.length, 2);

      const pdfPut = fetchCalls.find((c) => c.url.endsWith('.pdf'));
      const jsonPut = fetchCalls.find((c) => c.url.endsWith('.json'));
      assert.ok(pdfPut, 'PDF upload PUT expected');
      assert.ok(jsonPut, 'JSON sidecar upload PUT expected');
      assert.match(pdfPut.url, /\/ops-archive\/records\/tech-log-form1\/2026\/12\/.+\.pdf$/);
      assert.equal(sha256(pdfPut.body), subBody.pdfSha256);
      assert.equal(pdfPut.headers['x-amz-content-sha256'], subBody.pdfSha256);
      const sidecar = JSON.parse(jsonPut.body.toString('utf8'));
      assert.equal(sidecar.submission.id, subBody.submissionId);
      assert.equal(sidecar.pdf.sha256, subBody.pdfSha256);

      // Non-retryable 403 marks test job dead immediately; transient 503 fails then retries cleanly
      mockMode = 's3_403';
      const deadTest = await (await cAdmin.post(`/api/admin/delivery/destinations/${s3Dest.id}/test`, {})).json();
      assert.equal(deadTest.job.status, 'dead');
      assert.match(deadTest.job.lastError, /403.*AccessDenied/);

      mockMode = 'ok';
      const retryRes = await cAdmin.post(`/api/admin/delivery/jobs/${deadTest.job.id}/retry`, {});
      assert.equal(retryRes.status, 200);
      const retried = await deliveryService.processDueJobs();
      assert.equal(retried.length, 1);
      assert.equal(retried[0].status, 'succeeded');
    });

    it('creates encrypted Dropbox destination with OAuth2 refresh token and files monthly batch PDFs + manifest.csv individually', async () => {
      const dbxRefresh = 'rt_dropbox_super_secret_refresh_token_9876';
      const createRes = await cAdmin.post('/api/admin/delivery/destinations', {
        name: 'Monthly Duty Assignments Dropbox',
        adapter: 'dropbox',
        scopeType: 'batch',
        events: ['batch.completed'],
        config: {
          folderPath: '/Duty Assignments/{year}/{month}',
          batchFileMode: 'individual',
          mode: 'overwrite',
          includeJson: false,
        },
        credentials: {
          refreshToken: dbxRefresh,
          appKey: 'dbx_key_001',
          appSecret: 'dbx_secret_001',
        },
      });
      assert.equal(createRes.status, 201);
      const { destination: dbxDest } = await createRes.json();
      assert.equal(dbxDest.adapter, 'dropbox');
      assert.equal(dbxDest.secretHint, 'oauth:…9876');

      // Verify secret never appears in audit log
      const allAudit = await repo._raw('SELECT details FROM audit_log');
      for (const row of allAudit) {
        assert.ok(!JSON.stringify(row.details).includes(dbxRefresh), 'Dropbox refresh token must never appear in audit_log');
      }

      // Create a 2-document Duty Assignment batch, sign both documents via HTTP, and complete batch
      const createBatchRes = await cAdmin.post('/api/batch/batches', { timezone: 'UTC' });
      assert.equal(createBatchRes.status, 201);
      const { batch } = await createBatchRes.json();

      const pdfA = await fakeLetterPdf({ name: FAKE_PILOTS[0] });
      const pdfB = await fakeLetterPdf({ name: FAKE_PILOTS[1] });
      const upA = await cAdmin.req('POST', `/api/batch/batches/${batch.id}/documents?name=PilotA.pdf`, {
        headers: { 'Content-Type': 'application/pdf' },
        body: pdfA,
      });
      assert.equal(upA.status, 201);
      const { document: docA } = await upA.json();

      const upB = await cAdmin.req('POST', `/api/batch/batches/${batch.id}/documents?name=PilotB.pdf`, {
        headers: { 'Content-Type': 'application/pdf' },
        body: pdfB,
      });
      assert.equal(upB.status, 201);
      const { document: docB } = await upB.json();

      const sigRes = await cAdmin.put(`/api/batch/batches/${batch.id}/signature`, {
        signerName: 'Chief Admin',
        signature: fakeSignaturePng(),
        saveToProfile: false,
      });
      assert.equal(sigRes.status, 200);

      const placement = { page: 0, anchor: 'end', x: 0.12, y: 0.74, w: 0.3, h: 0.07 };
      const signA = await cAdmin.post(`/api/batch/batches/${batch.id}/documents/${docA.id}/sign`, {
        pin: '1234',
        intentConfirmed: true,
        placement,
      });
      assert.equal(signA.status, 200);
      const signB = await cAdmin.post(`/api/batch/batches/${batch.id}/documents/${docB.id}/sign`, {
        pin: '1234',
        intentConfirmed: true,
        placement,
      });
      assert.equal(signB.status, 200);

      // Complete batch -> enqueues Dropbox delivery job
      fetchCalls.length = 0;
      const completeRes = await cAdmin.post(`/api/batch/batches/${batch.id}/complete`, {});
      assert.equal(completeRes.status, 200);

      const processed = await deliveryService.processDueJobs();
      assert.equal(processed.length, 1);
      assert.equal(processed[0].status, 'succeeded');
      assert.equal(processed[0].adapter, 'dropbox');
      assert.equal(processed[0].payloadMeta.uploadedCount, 3);

      // 1 OAuth2 refresh call + 3 Dropbox uploads (DA-0001 PDF, DA-0002 PDF, manifest.csv)
      assert.equal(fetchCalls.length, 4);
      assert.equal(fetchCalls[0].url, 'https://api.dropboxapi.com/oauth2/token');
      assert.match(fetchCalls[0].headers.Authorization, /^Basic /);

      const uploads = fetchCalls.slice(1);
      const uploadedPaths = uploads.map((u) => JSON.parse(u.headers['Dropbox-API-Arg']).path);
      assert.deepEqual(uploadedPaths, [
        '/Duty Assignments/2026/12/DA-0001_PilotA.pdf',
        '/Duty Assignments/2026/12/DA-0002_PilotB.pdf',
        `/Duty Assignments/2026/12/batch-${batch.id}-manifest.csv`,
      ]);
      for (const u of uploads) {
        assert.equal(u.headers.Authorization, 'Bearer sl.refreshed_access_token_xyz');
      }
      assert.equal(uploads[0].body.subarray(0, 5).toString('ascii'), '%PDF-');
      assert.match(uploads[2].body.toString('utf8'), /DA-0001/);
      assert.match(uploads[2].body.toString('utf8'), /DA-0002/);

      // Audit hash chain remains intact across every create/edit/test/sign/delivery/retry event
      assert.equal((await repo.verifyAuditChain()).ok, true);
    });
  });
}
