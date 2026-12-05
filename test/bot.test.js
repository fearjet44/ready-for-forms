import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { createBatchService } from '../src/batch/service.js';
import { createBotApp, tokenSha256 } from '../src/bot/routes.js';
import { BOT_REPO_METHODS, readOnlyRepo } from '../src/bot/readonly-repo.js';
import { loadBotConfig, loadConfig } from '../src/config.js';
import { fakeSignaturePng } from './fixtures/values.js';
import { batchBackends } from './batch/backends.js';
import { FAKE_PILOTS, fakeLetterPdf } from './batch/fixtures.js';
import { silentLogger } from './helpers.js';

const TOKEN = 'unit-test-token-not-a-real-secret';
const LAST_PAGE_BOX = { page: 0, anchor: 'end', x: 0.12, y: 0.74, w: 0.3, h: 0.07 };
const BATCH_KEYS = ['batchId', 'counts', 'createdAt', 'kind', 'serialScope', 'signerName', 'updatedAt'];
const QUEUE_DOC_KEYS = ['claimedAt', 'documentId', 'filename', 'hasError', 'originalSha256', 'pageCount', 'position', 'status'];
const DETAIL_DOC_KEYS = [...QUEUE_DOC_KEYS, 'serial', 'signedAt', 'signedSha256'].sort();

const keys = (o) => Object.keys(o).sort();
const FORBIDDEN_KEY = /signature|placement|pdf|lastError|createdBy|userId|base64|bytes/i;
const allKeys = (v) => (Array.isArray(v) ? v.flatMap(allKeys) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...allKeys(x)]) : []);

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

const freePort = async () => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
};

for (const backend of batchBackends()) {
  describe(`bot read API (${backend.name})`, () => {
    const handle = backend.create();
    let repo;
    let server;
    let base;
    let batchId;
    let signedFile;
    const get = (p, { token = TOKEN, method = 'GET', headers = {} } = {}) =>
      fetch(base + p, { method, headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), ...headers } });
    const config = { ...loadConfig({ DRY_RUN: '1', BATCH_PASSCODE: 'test-passcode-not-real', BOT_READ_TOKEN_SHA256: tokenSha256(TOKEN) }) };

    before(async () => {
      repo = await handle.open();
      const service = createBatchService({ repo, limits: config.batch, waitMs: 5000 });
      // One batch with a signed letter, a pending letter and a skipped letter, and one empty batch.
      const batch = await service.createBatch({ timezone: 'America/New_York' });
      batchId = batch.id;
      const docs = [];
      for (const [i, pilot] of FAKE_PILOTS.slice(0, 3).entries()) {
        docs.push(await service.upload(batch.id, { filename: `Duty Assignment - ${pilot}.pdf`, bytes: await fakeLetterPdf({ pilot }) }));
        assert.equal(docs[i].status, 'pending');
      }
      await service.setSignature(batch.id, { signerName: 'A. Testpilot', signature: fakeSignaturePng() });
      await service.setPlacement(batch.id, LAST_PAGE_BOX);
      await service.sign(batch.id, docs[0].id);
      await service.skip(batch.id, docs[2].id);
      signedFile = docs[0].filename;
      await service.createBatch({});
      server = http.createServer(createBotApp({ config, repo, version: '9.9.9-test', logger: silentLogger }));
      base = await listen(server);
    });

    after(async () => {
      await new Promise((r) => server.close(r));
      await repo.close();
      await handle.dispose();
    });

    it('answers 401 without a usable bearer token, whatever the path', async () => {
      const cases = [
        ['/api/bot/status', null, {}],
        ['/api/bot/status', 'wrong-token', {}],
        ['/api/bot/queue', null, { Authorization: `Basic ${TOKEN}` }],
        ['/api/bot/queue', null, { Authorization: 'Bearer' }],
        ['/api/bot/nope', null, {}],
        ['/healthz', null, {}],
      ];
      // Each failure counts towards the per-address limit, so spread the cases over fresh listeners (4 each).
      for (const group of [cases.slice(0, 3), cases.slice(3)]) {
        const s = http.createServer(createBotApp({ config, repo, logger: silentLogger }));
        const url = await listen(s);
        try {
          for (const [p, token, headers] of group) {
            const res = await fetch(url + p, { headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), ...headers } });
            assert.equal(res.status, 401, `${p} ${token}`);
            assert.equal(res.headers.get('www-authenticate'), 'Bearer');
            assert.deepEqual(await res.json(), { error: 'Bearer token required' });
          }
        } finally {
          await new Promise((r) => s.close(r));
        }
      }
    });

    it('GET /api/bot/status reports queue counts and the last signed time', async () => {
      const res = await get('/api/bot/status');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = await res.json();
      assert.deepEqual(keys(body), ['batchEnabled', 'db', 'dryRun', 'lastSignedAt', 'ok', 'queue', 'scopes', 'version']);
      assert.equal(body.ok, true);
      assert.equal(body.version, '9.9.9-test');
      assert.equal(body.dryRun, true);
      assert.equal(body.batchEnabled, true);
      assert.deepEqual(body.queue, { pendingDocuments: 1, signingDocuments: 0, skippedDocuments: 1, openBatches: 1 });
      assert.match(body.lastSignedAt, /^\d{4}-\d{2}-\d{2}T/);
    });

    it('GET /api/bot/queue lists unsigned documents only, always with filename', async () => {
      const body = await (await get('/api/bot/queue')).json();
      assert.deepEqual(keys(body), ['batches', 'totals']);
      assert.deepEqual(body.totals, { pending: 1, signing: 0, skipped: 1 });
      assert.equal(body.batches.length, 1); // the empty batch and the fully-signed ones are not queue entries
      const [b] = body.batches;
      assert.deepEqual(keys(b), ['batchId', 'createdAt', 'documents', 'signerName']);
      assert.equal(b.batchId, batchId);
      assert.equal(b.signerName, 'A. Testpilot');
      assert.deepEqual(b.documents.map((d) => d.status), ['pending', 'skipped']);
      for (const d of b.documents) {
        assert.deepEqual(keys(d), QUEUE_DOC_KEYS);
        assert.match(d.filename, /^Duty Assignment - .+\.pdf$/);
        assert.match(d.originalSha256, /^[0-9a-f]{64}$/);
        assert.equal(d.hasError, false);
      }
      assert.ok(!b.documents.some((d) => d.filename === signedFile));
    });

    it('GET /api/bot/batches lists batches with counts', async () => {
      const body = await (await get('/api/bot/batches')).json();
      assert.deepEqual(keys(body), ['batches']);
      assert.equal(body.batches.length, 2);
      for (const b of body.batches) assert.deepEqual(keys(b), BATCH_KEYS);
      const full = body.batches.find((b) => b.batchId === batchId);
      assert.deepEqual(full.counts, { total: 3, signed: 1, skipped: 1, signing: 0, pending: 1 });
      assert.equal(full.serialScope, 'DA');
    });

    it('GET /api/bot/batches/:id returns document metadata incl. serial and filename, no blobs', async () => {
      const body = await (await get(`/api/bot/batches/${batchId}`)).json();
      assert.deepEqual(keys(body), ['batch', 'documents']);
      assert.deepEqual(keys(body.batch), BATCH_KEYS);
      assert.equal(body.documents.length, 3);
      for (const d of body.documents) assert.deepEqual(keys(d), DETAIL_DOC_KEYS);
      const signed = body.documents.find((d) => d.status === 'signed');
      assert.equal(signed.filename, signedFile);
      assert.match(signed.serial, /^DA-/);
      assert.match(signed.signedSha256, /^[0-9a-f]{64}$/);
      assert.match(signed.signedAt, /^\d{4}-/);
      const pending = body.documents.find((d) => d.status === 'pending');
      assert.equal(pending.serial, null);
      assert.equal(pending.signedAt, null);
    });

    it('never returns PDFs, signature data, placement or error text', async () => {
      for (const p of ['/api/bot/status', '/api/bot/queue', '/api/bot/batches', `/api/bot/batches/${batchId}`]) {
        const res = await get(p);
        assert.match(res.headers.get('content-type'), /^application\/json/);
        const text = await res.text();
        assert.ok(!text.startsWith('%PDF'), p);
        const leaked = allKeys(JSON.parse(text)).filter((k) => FORBIDDEN_KEY.test(k));
        assert.deepEqual(leaked, [], `${p} leaked fields`);
        assert.ok(!text.includes(fakeSignaturePng().slice(30, 60)), `${p} leaked signature image data`);
      }
      for (const p of [`/api/bot/batches/${batchId}/signature.png`, `/api/bot/batches/${batchId}/download.zip`, `/api/bot/batches/${batchId}/documents/1/signed.pdf`]) {
        assert.equal((await get(p)).status, 404, p);
      }
    });

    it('answers 405 to every non-GET method, even with a valid token, and changes nothing', async () => {
      const before = await (await get('/api/bot/batches')).text();
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        for (const p of ['/api/bot/status', `/api/bot/batches/${batchId}`, `/api/batch/batches/${batchId}/documents/1/sign`]) {
          const res = await fetch(base + p, { method, headers: { Authorization: `Bearer ${TOKEN}` }, body: method === 'POST' || method === 'PUT' ? '{}' : undefined });
          assert.equal(res.status, 405, `${method} ${p}`);
          // PUT/PATCH/DELETE/OPTIONS are refused before the token is even checked; POST only exists on the batch:prepare routes.
          assert.equal(res.headers.get('allow'), method === 'POST' ? 'GET, HEAD' : 'GET, HEAD, POST');
        }
      }
      assert.equal(await (await get('/api/bot/batches')).text(), before);
    });

    it('supports HEAD without a body', async () => {
      const res = await get('/api/bot/status', { method: 'HEAD' });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), '');
      assert.equal((await get('/api/bot/status', { method: 'HEAD', token: 'nope' })).status, 401);
    });

    it('404s unknown paths, missing batches and the main app routes', async () => {
      for (const p of ['/', '/healthz', '/api/config', '/api/forms', '/batch/', '/api/bot', '/api/bot/status/', '/api/bot/batches/abc', '/api/bot/batches/999999', '/api/batch/batches', '/../package.json']) {
        const res = await get(p);
        assert.equal(res.status, 404, p);
        assert.deepEqual(await res.json(), { error: 'Not found' });
      }
    });

    it('throttles one address after 5 bad tokens and ignores X-Forwarded-For', async () => {
      const app = createBotApp({ config, repo, logger: silentLogger });
      const s = http.createServer(app);
      const url = await listen(s);
      try {
        const call = (token, extra = {}) => fetch(`${url}/api/bot/status`, { headers: { Authorization: `Bearer ${token}`, ...extra } });
        for (let i = 0; i < 5; i++) assert.equal((await call('bad', { 'X-Forwarded-For': `10.0.0.${i}` })).status, 401);
        const throttled = await call(TOKEN, { 'X-Forwarded-For': '10.9.9.9' });
        assert.equal(throttled.status, 429);
        assert.equal((await throttled.json()).throttled, true);
        assert.equal((await call('bad')).status, 429);
      } finally {
        await new Promise((r) => s.close(r));
      }
    });

    it('does not count good requests towards the limit', async () => {
      for (let i = 0; i < 12; i++) assert.equal((await get('/api/bot/status')).status, 200);
    });
  });
}

describe('bot read API wiring', () => {
  it('readOnlyRepo exposes only the three read methods and the dialect, frozen', async () => {
    const calls = [];
    const fake = new Proxy({ dialect: 'fake' }, { get: (t, k) => (k in t ? t[k] : (...a) => (calls.push(String(k)), a)) });
    const ro = readOnlyRepo(fake);
    assert.deepEqual(Object.keys(ro).sort(), ['dialect', ...BOT_REPO_METHODS].sort());
    assert.ok(Object.isFrozen(ro));
    assert.deepEqual(BOT_REPO_METHODS, ['listBatches', 'getBatch', 'listBatchDocuments']);
    for (const write of ['createBatch', 'addBatchDocument', 'skipBatchDocument', 'claimDocumentSerial', 'getBatchDocumentPdf', 'getBatchSignature', 'appendAudit']) assert.equal(ro[write], undefined, write);
    await ro.listBatches({ limit: 1 });
    assert.deepEqual(calls, ['listBatches']);
  });

  it('loadBotConfig is off unless a valid SHA-256 digest is set', () => {
    const digest = tokenSha256('x');
    assert.deepEqual(loadBotConfig({}), { enabled: false, tokenSha256: '', port: 3001, invalid: false });
    assert.equal(loadBotConfig({ BOT_READ_TOKEN_SHA256: '  ' }).enabled, false);
    const ok = loadBotConfig({ BOT_READ_TOKEN_SHA256: ` ${digest.toUpperCase()} `, BOT_PORT: '3999' });
    assert.deepEqual(ok, { enabled: true, tokenSha256: digest, port: 3999, invalid: false });
    for (const bad of ['plain-token', digest.slice(1), `${digest}0`, 'g'.repeat(64)]) {
      const c = loadBotConfig({ BOT_READ_TOKEN_SHA256: bad });
      assert.equal(c.enabled, false, bad);
      assert.equal(c.tokenSha256, '');
      assert.equal(c.invalid, true);
    }
    assert.equal(loadBotConfig({ BOT_READ_TOKEN_SHA256: digest, BOT_PORT: '0' }).enabled, false);
    assert.equal(loadBotConfig({ BOT_READ_TOKEN_SHA256: digest, BOT_PORT: 'x' }).enabled, false);
    assert.equal(loadBotConfig({ BOT_READ_TOKEN_SHA256: digest, PORT: '3001' }).enabled, false); // must not collide with the main port
    assert.equal(loadConfig({ BOT_READ_TOKEN_SHA256: digest }).bot.enabled, true);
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
      while (!/listening on/.test(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      assert.match(out, /listening on/);
      return { child, out: () => out, stop: () => new Promise((r) => (child.once('exit', r), child.kill('SIGTERM'))) };
    };

    it('starts the bot listener only when BOT_READ_TOKEN_SHA256 is set, and keeps it separate from the main app', async () => {
      const [port, botPort] = [await freePort(), await freePort()];
      const srv = await run({ PORT: String(port), BOT_PORT: String(botPort), BOT_READ_TOKEN_SHA256: tokenSha256(TOKEN) });
      try {
        await new Promise((r) => setTimeout(r, 200));
        const bot = (p, token = TOKEN) => fetch(`http://127.0.0.1:${botPort}${p}`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal((await bot('/api/bot/status')).status, 200);
        assert.equal((await bot('/healthz')).status, 404);
        assert.equal((await bot('/api/bot/status', 'wrong')).status, 401);
        // The main port does not serve the bot routes.
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/bot/status`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 404);
        assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
        assert.ok(!srv.out().includes(TOKEN), 'the token must never be logged');
      } finally {
        await srv.stop();
      }
    });

    it('does not listen on the bot port without a token digest, or with an invalid one', async () => {
      for (const extra of [{}, { BOT_READ_TOKEN_SHA256: 'not-a-digest' }]) {
        const [port, botPort] = [await freePort(), await freePort()];
        const srv = await run({ PORT: String(port), BOT_PORT: String(botPort), ...extra });
        try {
          await new Promise((r) => setTimeout(r, 200));
          await assert.rejects(fetch(`http://127.0.0.1:${botPort}/api/bot/status`, { headers: { Authorization: `Bearer ${TOKEN}` } }));
          assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
          assert.ok(!/read-only bot API on/.test(srv.out()));
        } finally {
          await srv.stop();
        }
      }
    });
  });
});
