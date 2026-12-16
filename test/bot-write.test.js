import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createServer } from '../src/app.js';
import { API_TOKEN_SCOPES, BOT_LISTENER_SCOPES } from '../src/auth/crypto.js';
import { totpAt } from '../src/auth/mfa.js';
import { createAuthService } from '../src/auth/service.js';
import { createBotActions } from '../src/bot/actions.js';
import { createBotApp, tokenSha256 } from '../src/bot/routes.js';
import { createBatchService } from '../src/batch/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { fakeSignaturePng } from './fixtures/values.js';
import { batchBackends } from './batch/backends.js';
import { FAKE_PILOTS, fakeDocx, fakeLetterPdf } from './batch/fixtures.js';
import { createAuthClient, freePorts, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const LEGACY = 'unit-test-legacy-static-token-not-a-real-secret';
const LAST_PAGE_BOX = { page: 0, anchor: 'end', x: 0.12, y: 0.74, w: 0.3, h: 0.07 };
const PDF = 'application/pdf';
const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((r) => server.close(r));

async function allAudit(repo, batchId) {
  const out = [];
  for (const entityType of ['batch', 'batch_document']) out.push(...(await repo.listAudit({ entityType, limit: 1000 })));
  const docIds = new Set((await repo.listBatchDocuments(batchId)).map((d) => String(d.id)));
  return out.filter((a) => (a.entityType === 'batch' && String(a.entityId) === String(batchId)) || (a.entityType === 'batch_document' && docIds.has(String(a.entityId))));
}

for (const backend of batchBackends()) {
  describe(`bot upload/download with scoped tokens (${backend.name})`, () => {
    const handle = backend.create();
    let repo;
    let service;
    let authService;
    let server;
    let base;
    let config;
    let botUser;
    let viewerUser;
    let signedBatch; // has a signed, a pending and a skipped letter
    let signedDoc;
    let pendingDoc;
    let letter;
    const T = {}; // raw tokens by name
    const mint = async (userId, name, scopes) => {
      const { token, record } = await authService.createApiToken({ userId, name, scopes });
      T[name] = token;
      return record;
    };
    const call = (p, { token = T.all, method = 'GET', headers = {}, body, duplex } = {}) =>
      fetch(base + p, { method, headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), ...headers }, body, duplex });
    const post = (batchId, name, body, opts = {}) =>
      call(`/api/bot/batches/${batchId}/documents${name === null ? '' : `?name=${encodeURIComponent(name)}`}`, { method: 'POST', headers: { 'Content-Type': PDF }, body, ...opts });
    const newBatch = async () => (await (await call('/api/bot/batches', { method: 'POST' })).json()).batch.batchId;
    const botApp = (cfg, repoOverride = repo, serviceOverride = service) =>
      http.createServer(createBotApp({ config: cfg, repo: repoOverride, actions: createBotActions({ repo: repoOverride, service: serviceOverride }), logger: silentLogger, verifyToken: (t) => authService.verifyBotToken(t) }));

    before(async () => {
      letter = await fakeLetterPdf({ pilot: FAKE_PILOTS[0] });
      config = loadConfig({ BOT_API_ENABLED: '1', BOT_READ_TOKEN_SHA256: tokenSha256(LEGACY), BATCH_MAX_FILES: '3' });
      config.batch = { ...config.batch, maxFileBytes: 20_000, maxTotalBytes: letter.length * 2 + 500 };
      repo = await handle.open();
      authService = createAuthService({ repo, config });
      // generous service only to seed fixtures; the app under test uses the small limits above
      service = createBatchService({ repo, limits: { maxFiles: 50, maxFileBytes: 5 * 1_048_576, maxTotalBytes: 50 * 1_048_576 }, waitMs: 5000 });
      botUser = await seedUser(repo, { email: 'records-bot@example.com', displayName: 'Pilot Records bot', role: 'mechanic', password: 'bot-user-long-passphrase' });
      viewerUser = await seedUser(repo, { email: 'viewer-bot@example.com', displayName: 'Viewer', role: 'viewer', password: 'viewer-long-passphrase' });
      await mint(botUser.id, 'all', ['bot:read', 'batch:read', 'batch:prepare', 'batch:download']);
      await mint(botUser.id, 'read', ['bot:read']);
      await mint(botUser.id, 'batchread', ['batch:read']);
      await mint(botUser.id, 'prepare', ['batch:prepare']);
      await mint(botUser.id, 'download', ['batch:download']);
      await mint(botUser.id, 'forms', ['forms:read']);
      await mint(viewerUser.id, 'viewerprep', ['batch:prepare']);
      await mint(viewerUser.id, 'viewerdl', ['batch:download']);

      const batch = await service.createBatch({ timezone: 'America/New_York' });
      signedBatch = batch.id;
      const docs = [];
      for (const pilot of FAKE_PILOTS.slice(0, 3)) docs.push(await service.upload(batch.id, { filename: `Duty Assignment - ${pilot}.pdf`, bytes: await fakeLetterPdf({ pilot }) }));
      await service.setSignature(batch.id, { signerName: 'A. Testpilot', signature: fakeSignaturePng() });
      await service.setPlacement(batch.id, LAST_PAGE_BOX);
      await service.sign(batch.id, docs[0].id);
      await service.skip(batch.id, docs[2].id);
      [signedDoc, pendingDoc] = [docs[0], docs[1]];
      server = botApp(config, repo, createBatchService({ repo, limits: config.batch }));
      base = await listen(server);
    });

    after(async () => {
      await close(server);
      await repo.close();
      await handle.dispose();
    });

    it('declares the scopes: batch:download is new, and is the only addition', () => {
      assert.ok(API_TOKEN_SCOPES.includes('batch:download'));
      assert.deepEqual([...BOT_LISTENER_SCOPES].sort(), ['batch:download', 'batch:prepare', 'batch:read', 'bot:read']);
    });

    it('the legacy static read token and read-only DB tokens are refused (403) on every upload and download route, and nothing changes', async () => {
      const batchesBefore = (await repo.listBatches({ limit: 100 })).length;
      const auditBefore = (await repo.listAudit({ limit: 1000 })).length;
      for (const token of [LEGACY, T.read, T.batchread]) {
        for (const [method, p, headers, body] of [
          ['POST', '/api/bot/batches', {}, undefined],
          ['POST', `/api/bot/batches/${signedBatch}/documents?name=a.pdf`, { 'Content-Type': PDF }, letter],
          ['GET', `/api/bot/documents/${signedDoc.id}/signed.pdf`, {}, undefined],
        ]) {
          const res = await call(p, { token, method, headers, body });
          assert.equal(res.status, 403, `${method} ${p}`);
          assert.ok(!JSON.stringify(await res.json()).includes('%PDF'));
        }
      }
      assert.equal((await repo.listBatches({ limit: 100 })).length, batchesBefore);
      assert.equal((await repo.listAudit({ limit: 1000 })).length, auditBefore);
      // a forms:read token has no bot-listener scope at all, so it is not a bot token: 401 (own listener: 401s are throttled)
      const s = botApp(config);
      const url = await listen(s);
      try {
        assert.equal((await fetch(`${url}/api/bot/status`, { headers: { Authorization: `Bearer ${T.forms}` } })).status, 401);
        assert.equal((await fetch(`${url}/api/bot/batches`, { method: 'POST', headers: { Authorization: `Bearer ${T.forms}` } })).status, 401);
      } finally {
        await close(s);
      }
    });

    it('scopes are independent: prepare cannot read or download, download cannot read or upload, and reads still work as before', async () => {
      assert.equal((await call('/api/bot/status', { token: T.prepare })).status, 403);
      assert.equal((await call('/api/bot/queue', { token: T.download })).status, 403);
      assert.equal((await call(`/api/bot/documents/${signedDoc.id}/signed.pdf`, { token: T.prepare })).status, 403);
      assert.equal((await call(`/api/bot/batches/${signedBatch}/documents?name=a.pdf`, { token: T.download, method: 'POST', headers: { 'Content-Type': PDF }, body: letter })).status, 403);
      const legacy = await call('/api/bot/status', { token: LEGACY });
      assert.equal(legacy.status, 200);
      assert.deepEqual((await legacy.json()).scopes, ['bot:read']);
      for (const t of [T.read, T.batchread, T.all]) assert.equal((await call('/api/bot/queue', { token: t })).status, 200);
      assert.deepEqual((await (await call('/api/bot/status', { token: T.all })).json()).scopes.sort(), ['batch:download', 'batch:prepare', 'batch:read', 'bot:read']);
    });

    it('401 without a token, with a wrong token, or with a non-bot token string, before any route or body handling', async () => {
      const s = botApp(config);
      const url = await listen(s);
      try {
        for (const [method, p, token] of [
          ['POST', '/api/bot/batches', null],
          ['POST', `/api/bot/batches/${signedBatch}/documents?name=a.pdf`, 'r4f_not_a_real_token'],
          ['GET', `/api/bot/documents/${signedDoc.id}/signed.pdf`, null],
          ['POST', '/api/bot/nope', 'wrong'],
        ]) {
          const res = await fetch(url + p, { method, headers: { 'Content-Type': PDF, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: method === 'POST' ? letter : undefined });
          assert.equal(res.status, 401, `${method} ${p}`);
          assert.equal(res.headers.get('www-authenticate'), 'Bearer');
        }
      } finally {
        await close(s);
      }
    });

    it('revoked tokens and deactivated users stop working on the bot listener', async () => {
      const s = botApp(config);
      const url = await listen(s);
      const make = (token) => fetch(`${url}/api/bot/batches`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      try {
      const rec = await mint(botUser.id, 'tmp-revoked', ['batch:prepare']);
      assert.equal((await make(T['tmp-revoked'])).status, 201);
      await authService.revokeApiToken(rec.id);
      assert.equal((await make(T['tmp-revoked'])).status, 401);
      const other = await seedUser(repo, { email: 'gone@example.com', displayName: 'Gone', role: 'mechanic', password: 'gone-long-passphrase' });
      await mint(other.id, 'tmp-inactive', ['batch:prepare']);
      await authService.updateUser(other.id, { active: false });
      assert.equal((await make(T['tmp-inactive'])).status, 401);
          } finally {
        await close(s);
      }
    });

    it('a token whose user may not upload (viewer role) gets 403 on upload routes; download follows the scope', async () => {
      assert.equal((await call('/api/bot/batches', { token: T.viewerprep, method: 'POST' })).status, 403);
      const res = await post(signedBatch, 'a.pdf', letter, { token: T.viewerprep });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).code, 'forbidden_role');
      assert.equal((await call(`/api/bot/documents/${signedDoc.id}/signed.pdf`, { token: T.viewerdl })).status, 200);
    });

    it('creates an empty pending batch, attributed to the token user and labelled bot-api', async () => {
      const res = await call('/api/bot/batches?timezone=America/Chicago', { method: 'POST', token: T.prepare });
      assert.equal(res.status, 201);
      const { batch } = await res.json();
      assert.equal(batch.counts.pending, 0);
      const create = (await allAudit(repo, batch.batchId)).find((a) => a.action === 'batch.create');
      assert.equal(create.details.via, 'bot-api');
      assert.equal(create.actorUserId, botUser.id);
    });

    it('uploads a PDF into a pending batch: 201 with metadata, queued as pending, audited with the user and bot-api', async () => {
      const id = await newBatch();
      const res = await post(id, 'Duty Assignment - Test.pdf', letter, { token: T.prepare });
      assert.equal(res.status, 201);
      const { document } = await res.json();
      assert.deepEqual(Object.keys(document).sort(), ['batchId', 'claimedAt', 'documentId', 'filename', 'hasError', 'originalSha256', 'pageCount', 'position', 'status']);
      assert.equal(document.status, 'pending');
      assert.equal(document.filename, 'Duty Assignment - Test.pdf');
      assert.equal(document.pageCount, 1);
      const queue = await (await call('/api/bot/queue', { token: T.read })).json();
      assert.ok(queue.batches.find((b) => b.batchId === id).documents.some((d) => d.documentId === document.documentId && d.status === 'pending'));
      const up = (await allAudit(repo, id)).find((a) => a.action === 'batch.document.upload');
      assert.equal(up.details.via, 'bot-api');
      assert.equal(up.actorUserId, botUser.id);
      assert.equal(up.details.sha256, document.originalSha256);
      assert.doesNotMatch(JSON.stringify(up), /Duty Assignment/); // file names stay out of the audit log
    });

    it('rejects anything that is not a PDF, and audits the rejection', async () => {
      const id = await newBatch();
      const junk = Buffer.concat([Buffer.from('\n\n'), letter]); // a valid PDF, but not starting with %PDF-
      for (const [body, label] of [[fakeDocx(), 'docx'], [Buffer.from('just some text'), 'text'], [junk, 'leading junk'], [Buffer.alloc(0), 'empty']]) {
        const res = await post(id, 'x.pdf', body);
        assert.ok([415, 422].includes(res.status), `${label}: ${res.status}`);
        const json = await res.json();
        assert.ok(json.error && json.code, label);
      }
      assert.equal((await post(id, 'letter.docx', fakeDocx())).status, 415);
      const rejects = (await allAudit(repo, id)).filter((a) => a.action === 'batch.document.reject');
      assert.ok(rejects.length >= 4);
      assert.ok(rejects.every((a) => a.details.via === 'bot-api' && a.actorUserId === botUser.id));
      assert.equal((await repo.listBatchDocuments(id)).length, 0);
    });

    it('requires Content-Type: application/pdf and ?name=', async () => {
      const id = await newBatch();
      for (const type of ['application/octet-stream', 'multipart/form-data; boundary=x', 'text/plain']) {
        const res = await call(`/api/bot/batches/${id}/documents?name=a.pdf`, { method: 'POST', headers: { 'Content-Type': type }, body: letter });
        assert.equal(res.status, 415, type);
        assert.equal((await res.json()).code, 'unsupported_media_type');
      }
      assert.equal((await post(id, null, letter)).status, 400);
      assert.equal((await post(id, '   ', letter)).status, 400);
      assert.equal((await post(id, 'ok.pdf', letter, { headers: { 'Content-Type': 'application/pdf; charset=binary' } })).status, 201);
    });

    it('sanitises the file name', async () => {
      const id = await newBatch();
      const res = await post(id, '../../etc/passwd\r\nX-Evil: 1.pdf', letter);
      assert.equal(res.status, 201);
      assert.doesNotMatch((await res.json()).document.filename, /[\\/\r\n]/);
    });

    it('enforces the per-file size limit, both declared and streamed, and audits it', async () => {
      const id = await newBatch();
      const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(config.batch.maxFileBytes + 10, 0x20)]);
      const declared = await post(id, 'big.pdf', big);
      assert.equal(declared.status, 413);
      assert.equal((await declared.json()).code, 'too_large');
      const chunked = await post(id, 'big.pdf', new ReadableStream({ start(c) { c.enqueue(new Uint8Array(big)); c.close(); } }), { duplex: 'half' });
      assert.equal(chunked.status, 413);
      const rejects = (await allAudit(repo, id)).filter((a) => a.action === 'batch.document.reject' && a.details.code === 'too_large');
      assert.equal(rejects.length, 2);
      assert.ok(rejects.every((a) => a.details.via === 'bot-api' && a.actorUserId === botUser.id));
      assert.equal((await repo.listBatchDocuments(id)).length, 0);
    });

    it('enforces the total-size (413) and file-count (409) limits', async () => {
      const total = await newBatch();
      assert.equal((await post(total, 'one.pdf', letter)).status, 201);
      assert.equal((await post(total, 'two.pdf', await fakeLetterPdf({ pilot: FAKE_PILOTS[1] }))).status, 201);
      const over = await post(total, 'three.pdf', await fakeLetterPdf({ pilot: FAKE_PILOTS[2] }));
      assert.equal(over.status, 413); // same status and code as the signed-in upload path
      assert.equal((await over.json()).code, 'batch_too_large');

      const cfg = { ...config, batch: { ...config.batch, maxTotalBytes: 50 * 1_048_576 } };
      const s = botApp(cfg, repo, createBatchService({ repo, limits: cfg.batch }));
      const url = await listen(s);
      try {
        const count = (await (await fetch(`${url}/api/bot/batches`, { method: 'POST', headers: { Authorization: `Bearer ${T.prepare}` } })).json()).batch.batchId;
        const up = (n) => fetch(`${url}/api/bot/batches/${count}/documents?name=${n}.pdf`, { method: 'POST', headers: { Authorization: `Bearer ${T.prepare}`, 'Content-Type': PDF }, body: letter });
        for (const n of ['a', 'b', 'c']) assert.equal((await up(n)).status, 201);
        const full = await up('d'); // BATCH_MAX_FILES=3
        assert.equal(full.status, 409);
        assert.equal((await full.json()).code, 'batch_full');
      } finally {
        await close(s);
      }
    });

    it('404s an unknown batch and 409s a batch that has started signing', async () => {
      assert.equal((await post(999999, 'a.pdf', letter)).status, 404);
      const res = await post(signedBatch, 'late.pdf', letter);
      assert.equal(res.status, 409);
      assert.equal((await res.json()).code, 'batch_not_pending');
      assert.equal((await repo.listBatchDocuments(signedBatch)).length, 3);
    });

    it('downloads a signed PDF by document id, audited with the user and bot-api', async () => {
      const res = await call(`/api/bot/documents/${signedDoc.id}/signed.pdf`, { token: T.download });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), PDF);
      assert.match(res.headers.get('content-disposition'), /^attachment; filename=/);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
      const dl = (await allAudit(repo, signedBatch)).filter((a) => a.action === 'batch.document.download' && a.details.via === 'bot-api' && a.actorUserId === botUser.id);
      assert.equal(dl.length, 1);
      assert.equal(dl[0].actorUserId, botUser.id);
      assert.notEqual(dl[0].details.serial, undefined);
    });

    it('does not hand out unsigned, skipped, unknown or malformed documents; HEAD cannot trigger a download', async () => {
      const skipped = (await repo.listBatchDocuments(signedBatch)).find((d) => d.status === 'skipped');
      assert.equal((await call(`/api/bot/documents/${pendingDoc.id}/signed.pdf`)).status, 409);
      assert.equal((await call(`/api/bot/documents/${skipped.id}/signed.pdf`)).status, 409);
      assert.equal((await call('/api/bot/documents/999999/signed.pdf')).status, 404);
      assert.equal((await call('/api/bot/documents/abc/signed.pdf')).status, 404);
      assert.equal((await call(`/api/bot/documents/${signedDoc.id}/original.pdf`)).status, 404);
      const before = (await allAudit(repo, signedBatch)).length;
      const head = await call(`/api/bot/documents/${signedDoc.id}/signed.pdf`, { method: 'HEAD' });
      assert.equal(head.status, 405);
      assert.equal(head.headers.get('allow'), 'GET');
      assert.equal((await allAudit(repo, signedBatch)).length, before);
    });

    it('has no route that signs, approves, releases, skips, edits or deletes, even with every bot scope', async () => {
      const snapshot = async () => JSON.stringify([await repo.listBatches({ limit: 100 }), await repo.listBatchDocuments(signedBatch)]);
      const before = await snapshot();
      const b = signedBatch;
      const paths = [
        `/api/bot/batches/${b}`, `/api/bot/batches/${b}/sign`, `/api/bot/batches/${b}/approve`, `/api/bot/batches/${b}/release`,
        `/api/bot/batches/${b}/signature`, `/api/bot/batches/${b}/placement`, `/api/bot/batches/${b}/documents/${pendingDoc.id}`,
        `/api/bot/batches/${b}/documents/${pendingDoc.id}/sign`, `/api/bot/batches/${b}/documents/${pendingDoc.id}/skip`,
        `/api/bot/documents/${pendingDoc.id}`, `/api/bot/documents/${pendingDoc.id}/sign`, `/api/bot/documents/${pendingDoc.id}/signed.pdf`,
        `/api/bot/documents/${signedDoc.id}/void`, '/api/bot/status', '/api/bot/queue',
        `/api/batch/batches/${b}/documents/${pendingDoc.id}/sign`, `/api/batch/batches/${b}/sign-all`, '/api/batch/batches',
      ];
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        for (const p of paths) {
          const res = await call(p, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'DELETE' ? undefined : '{}' });
          assert.equal(res.status, 405, `${method} ${p}`);
        }
      }
      assert.equal(await snapshot(), before);
      for (const p of [`/api/bot/batches/${b}/sign`, `/api/bot/batches/${b}/download.zip`, `/api/bot/documents/${pendingDoc.id}`]) assert.equal((await call(p)).status, 404, p);
      assert.equal((await call(`/api/bot/batches/${b}/documents`)).status, 405);
      assert.equal((await call(`/api/bot/batches/${b}/documents`)).headers.get('allow'), 'POST');
    });

    it('stays off the main port: a Bearer token with every scope cannot sign, skip, set signature, or complete there, while read/download works and bot routes 404', async () => {
      const mainConfig = loadConfig({});
      const app = createServer({ config: mainConfig, registry, repo, authService, logger: silentLogger });
      const url = await listen(app);
      try {
        const c = createAuthClient(url);
        const bearer = T.all;
        for (const [method, p] of [
          ['POST', `/api/batch/batches/${signedBatch}/documents/${pendingDoc.id}/sign`],
          ['POST', `/api/batch/batches/${signedBatch}/documents/${pendingDoc.id}/skip`],
          ['PUT', `/api/batch/batches/${signedBatch}/signature`],
          ['POST', `/api/batch/batches/${signedBatch}/complete`],
          ['POST', `/api/batch/batches/${signedBatch}/deliver`],
        ]) {
          const r = await c.req(method, p, { bearer, json: {} });
          assert.equal(r.status, 403, `${method} ${p}`);
          assert.equal((await r.json()).code, 'human_session_required', `${method} ${p}`);
        }
        assert.equal((await c.req('GET', `/api/batch/batches/${signedBatch}/documents/${signedDoc.id}/signed.pdf`, { bearer })).status, 200);
        assert.equal((await c.req('GET', `/api/batch/batches/${signedBatch}/download.zip`, { bearer })).status, 200);
        // the bot routes themselves do not exist on the main listener
        assert.equal((await c.get('/api/bot/status', { bearer })).status, 404);
        assert.equal((await c.req('POST', '/api/bot/batches', { bearer, json: {} })).status, 404);
      } finally {
        await close(app);
      }
    });

    it('throttles batch creation per address', async () => {
      const s = botApp(config);
      const url = await listen(s);
      try {
        const make = () => fetch(`${url}/api/bot/batches`, { method: 'POST', headers: { Authorization: `Bearer ${T.prepare}` } });
        for (let i = 0; i < 10; i++) assert.equal((await make()).status, 201);
        const res = await make();
        assert.equal(res.status, 429);
        assert.equal((await res.json()).throttled, true);
      } finally {
        await close(s);
      }
    });

    it('5 bad tokens throttle POSTs too; a read-only token on a write route does not count as a bad token', async () => {
      const s = botApp(config);
      const url = await listen(s);
      try {
        const make = (token) => fetch(`${url}/api/bot/batches`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
        for (let i = 0; i < 8; i++) assert.equal((await make(T.read)).status, 403);
        for (let i = 0; i < 5; i++) assert.equal((await make('bad')).status, 401);
        assert.equal((await make(T.prepare)).status, 429);
      } finally {
        await close(s);
      }
    });

    it('does not leak internals on a server error', async () => {
      const broken = { ...repo, getBatch: async () => { throw new Error('secret db path /var/lib/x'); }, getBatchDocument: async () => { throw new Error('secret'); } };
      const s = botApp(config, broken);
      const url = await listen(s);
      try {
        const res = await fetch(`${url}/api/bot/batches/1/documents?name=a.pdf`, { method: 'POST', headers: { Authorization: `Bearer ${T.prepare}`, 'Content-Type': PDF }, body: letter });
        assert.equal(res.status, 500);
        assert.ok(!JSON.stringify(await res.json()).includes('secret'));
      } finally {
        await close(s);
      }
    });
  });
}

describe('bot upload/download wiring', () => {
  it('the actions object exposes only create, upload, reject-oversize and signed download, frozen', () => {
    const actions = createBotActions({ repo: {}, service: {} });
    assert.deepEqual(Object.keys(actions).sort(), ['createBatch', 'rejectOversize', 'signedDocument', 'uploadDocument']);
    assert.ok(Object.isFrozen(actions));
  });

  describe('server.js', () => {
    const run = async (env) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
        cwd: new URL('..', import.meta.url).pathname,
        env: { PATH: process.env.PATH, HOST: '127.0.0.1', DRY_RUN: '1', DB_PATH: ':memory:', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      const deadline = Date.now() + 15_000;
      while (!/bot API on/.test(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      assert.match(out, /bot API on/);
      return { out: () => out, stop: () => new Promise((r) => (child.once('exit', r), child.kill('SIGTERM'))) };
    };

    it('end to end: an admin issues scoped tokens on the main port, the bot uses them on the bot port, nothing signs', async () => {
      const [port, botPort] = await freePorts(2);
      const adminPassword = 'bootstrap-long-passphrase-not-real';
      const srv = await run({
        PORT: String(port),
        BOT_PORT: String(botPort),
        BOT_API_ENABLED: '1',
        ADMIN_EMAIL: 'chief@example.com',
        ADMIN_PASSWORD: adminPassword,
        MFA_KEY: TEST_MFA_KEY,
      });
      try {
        const main = createAuthClient(`http://127.0.0.1:${port}`);
        assert.equal((await main.login('chief@example.com', adminPassword)).status, 200);
        const startRes = await main.post('/api/auth/mfa/enroll/start', { currentPassword: adminPassword });
        assert.equal(startRes.status, 200);
        const { secret } = await startRes.json();
        const code = totpAt(secret, Math.floor(Date.now() / 1000 / 30));
        assert.equal((await main.post('/api/auth/mfa/enroll/confirm', { code })).status, 200);
        const me = await (await main.get('/api/auth/me')).json();
        const issue = async (name, scopes) => (await (await main.post('/api/admin/tokens', { userId: me.user.id, name, scopes })).json()).token;
        const prep = await issue('Pilot Records upload', ['batch:prepare']);
        const dl = await issue('Pilot Records download', ['batch:download']);
        const rd = await issue('Pilot Records read', ['bot:read']);
        const url = `http://127.0.0.1:${botPort}`;
        const auth = (t) => ({ Authorization: `Bearer ${t}` });
        const letter = await fakeLetterPdf({});
        assert.equal((await fetch(`${url}/api/bot/batches`, { method: 'POST', headers: auth(rd) })).status, 403);
        const created = await fetch(`${url}/api/bot/batches`, { method: 'POST', headers: auth(prep) });
        assert.equal(created.status, 201);
        const { batch } = await created.json();
        const up = await fetch(`${url}/api/bot/batches/${batch.batchId}/documents?name=a.pdf`, { method: 'POST', headers: { ...auth(prep), 'Content-Type': PDF }, body: letter });
        assert.equal(up.status, 201);
        const { document } = await up.json();
        assert.equal((await fetch(`${url}/api/bot/documents/${document.documentId}/signed.pdf`, { headers: auth(dl) })).status, 409); // unsigned
        assert.equal((await fetch(`${url}/api/bot/queue`, { headers: auth(rd) })).status, 200);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/bot/batches`, { method: 'POST', headers: auth(prep) })).status, 404);
        for (const t of [prep, dl, rd, adminPassword]) assert.ok(!srv.out().includes(t), 'secrets must never be logged');
      } finally {
        await srv.stop();
      }
    });
  });
});
