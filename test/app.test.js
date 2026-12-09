import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { createRepository } from '../src/storage/index.js';
import { cdcValues, form1Values } from './fixtures/values.js';
import { createAuthClient, seedUser, silentLogger } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

async function startServer(env, { send } = {}) {
  const config = { ...loadConfig(env), outDir: mkdtempSync(path.join(tmpdir(), 'r4f-out-')) };
  const repo = await createRepository({ dbPath: ':memory:' });
  await repo.migrate();
  for (const f of registry.list()) await repo.upsertForm(f);
  const pilot = await seedUser(repo, { email: 'pilot@example.com', displayName: 'Test Pilot', role: 'pilot', pin: '1234' });
  const server = createServer({ config, registry, repo, send, logger: silentLogger });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = createAuthClient(base);
  assert.equal((await client.login(pilot.email, 'long-test-passphrase')).status, 200);
  return {
    base,
    repo,
    pilot,
    client,
    post: (p, body) => client.post(p, body),
    get: (p) => client.get(p),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
    },
  };
}

describe('HTTP app (DRY_RUN default, DEFAULT_TO_EMAIL set)', () => {
  let s;
  before(async () => {
    s = await startServer({ DEFAULT_TO_EMAIL: 'fltdocs@example.com', MAIL_FROM: 'forms@example.com' });
  });
  after(() => s.close());

  it('GET /healthz', async () => {
    assert.deepEqual(await (await fetch(`${s.base}/healthz`)).json(), { ok: true, dryRun: true, db: 'sqlite' });
  });

  it('GET /api/forms and /api/forms/:id require login and serve form defs', async () => {
    assert.equal((await fetch(`${s.base}/api/forms`)).status, 401);
    const { forms } = await (await s.get('/api/forms')).json();
    assert.deepEqual(forms.map((f) => f.id), ['aircraft-release', 'cdc-attachment-a', 'mx-discrepancy-mel', 'tech-log-form1']);
    const def = await (await s.get('/api/forms/tech-log-form1')).json();
    assert.equal(def.fields.length, 279);
    assert.equal((await s.get('/api/forms/nope')).status, 404);
  });

  it('GET /api/forms/:id/template.pdf serves the blank template', async () => {
    const res = await s.get('/api/forms/cdc-attachment-a/template.pdf');
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    const doc = await PDFDocument.load(await res.arrayBuffer());
    assert.equal(doc.getForm().getFields().length, 6);
  });

  it('POST /render returns a filled PDF for both forms', async () => {
    for (const [id, values, pages] of [['cdc-attachment-a', cdcValues(), 3], ['tech-log-form1', form1Values(), 1]]) {
      const res = await s.post(`/api/forms/${id}/render`, { values });
      assert.equal(res.status, 200, id);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      assert.equal((await PDFDocument.load(await res.arrayBuffer())).getPageCount(), pages, id);
    }
  });

  it('POST /render validates input', async () => {
    const res = await s.post('/api/forms/tech-log-form1/render', { values: { nope: 'x' } });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /^Check: unknown field "nope"/);
  });

  it('POST /submit (Form 1) in DRY_RUN attributes userId, serial issuedBy, signer intent, and audit actorUserId', async () => {
    const res = await s.post('/api/forms/tech-log-form1/submit', {
      values: form1Values(),
      to: 'ops@example.com',
      pin: '1234',
      intentConfirmed: true,
    });
    const out = await res.json();
    assert.equal(res.status, 200);
    assert.equal(out.dryRun, true);
    assert.deepEqual(out.wouldEmail, ['ops@example.com']);
    assert.equal(out.subject, 'Tech Log Form 1 - N123AB - 3AB 000001 - 2026-11-03');
    assert.equal(out.filename, 'tech-log-form1-N123AB-3AB-000001-2026-11-03.pdf');
    assert.equal(out.serial, '3AB 000001');
    assert.equal(Buffer.from(out.pdfBase64, 'base64').subarray(0, 4).toString(), '%PDF');

    const sub = await s.repo.getSubmission(out.submissionId);
    assert.equal(sub.status, 'submitted');
    assert.equal(sub.userId, s.pilot.id);
    assert.equal(sub.tail, 'N123AB');
    assert.equal(sub.data.leg1_origin, 'KTEB');
    assert.equal(sub.pdfSha256, out.pdfSha256);

    const [serial] = await s.repo.listSerials({ scope: 'N123AB' });
    assert.equal(serial.issuedBy, s.pilot.id);

    const audit = await s.repo.listAudit({ entityType: 'submission', entityId: out.submissionId });
    assert.deepEqual(audit.map((a) => [a.action, a.actorUserId, a.details.recipients]), [['submission.dry_run', s.pilot.id, 1]]);
    assert.doesNotMatch(JSON.stringify(audit), /@/);
  });

  it('POST /submit (CDC) stores no names or form values', async () => {
    const out = await (await s.post('/api/forms/cdc-attachment-a/submit', { values: cdcValues(), to: '' })).json();
    assert.equal(out.filename, 'CDC-Attestation_N123AB_2026-11-03_MYNN_Jane-Testpassenger.pdf');
    const sub = await s.repo.getSubmission(out.submissionId);
    assert.deepEqual(sub.data, {});
    assert.equal(sub.userId, s.pilot.id);
    assert.equal(sub.tail, 'N123AB');
    assert.doesNotMatch(JSON.stringify(sub), /Jane/);
  });

  it('rejects malformed JSON, oversize bodies and unknown routes', async () => {
    const bad = await s.client.req('POST', '/api/forms/tech-log-form1/render', { body: '{nope' });
    assert.equal(bad.status, 400);
    const big = await s.client.req('POST', '/api/forms/tech-log-form1/render', { body: 'x'.repeat(1_100_000) });
    assert.equal(big.status, 413);
    assert.equal((await s.get('/api/nothing')).status, 404);
  });

  it('serves the UI with CSP + no-store, the CDC page, and blocks path traversal', async () => {
    const index = await fetch(`${s.base}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(index.headers.get('cache-control'), 'no-store');
    assert.match(await index.text(), /Ready 4 Forms/);
    const cdc = await fetch(`${s.base}/forms/cdc-attachment-a/`);
    assert.equal(cdc.status, 200);
    assert.match(await cdc.text(), /TRAVELER DISCLOSURE AND ATTESTATION/);
    assert.equal((await fetch(`${s.base}/..%2fpackage.json`)).status, 404);
  });
});

describe('HTTP app (live Postmark, mocked transport)', () => {
  let s;
  const sent = [];
  before(async () => {
    const send = async (cfg, message, pdf) => {
      sent.push({ message, pdf });
      return { id: 'pm-1' };
    };
    s = await startServer({ DRY_RUN: '0', POSTMARK_SERVER_TOKEN: 'test-token-not-real', MAIL_FROM: 'forms@example.com' }, { send });
  });
  after(() => s.close());

  it('emails the PDF and marks the submission emailed', async () => {
    const out = await (
      await s.post('/api/forms/tech-log-form1/submit', { values: form1Values(), to: ['ops@example.com'], pin: '1234', intentConfirmed: true })
    ).json();
    assert.equal(out.dryRun, undefined);
    assert.deepEqual(out.emailed, ['ops@example.com']);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].message.to, ['ops@example.com']);
    assert.equal(sent[0].pdf.subarray(0, 5).toString(), '%PDF-');
    assert.equal((await s.repo.getSubmission(out.submissionId)).status, 'emailed');
  });

  it('blank Email to = download only (no send, PDF returned)', async () => {
    const out = await (
      await s.post('/api/forms/tech-log-form1/submit', { values: form1Values(), pin: '1234', intentConfirmed: true })
    ).json();
    assert.deepEqual(out.emailed, []);
    assert.ok(out.pdfBase64);
    assert.equal(sent.length, 1);
    const audit = await s.repo.listAudit({ entityType: 'submission', entityId: out.submissionId });
    assert.equal(audit[0].action, 'submission.download_only');
  });
});
