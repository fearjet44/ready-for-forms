import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PDFDocument } from 'pdf-lib';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { createRepository } from '../src/storage/index.js';
import { cdcValues, form1Values } from './fixtures/values.js';
import { silentLogger } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

async function startServer(env, { fetchImpl } = {}) {
  const config = loadConfig(env);
  const repo = await createRepository({ dbPath: ':memory:' });
  await repo.migrate();
  for (const f of registry.list()) await repo.upsertForm(f);
  const server = http.createServer(createApp({ config, registry, repo, fetchImpl, logger: silentLogger }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    repo,
    post: (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
    },
  };
}

describe('HTTP app (DRY_RUN with default recipient)', () => {
  let s;
  before(async () => {
    s = await startServer({ DRY_RUN: 'true', DEFAULT_RECIPIENT: 'fltdocs@example.com', MAIL_FROM: 'forms@example.com' });
  });
  after(() => s.close());

  it('GET /healthz', async () => {
    assert.deepEqual(await (await fetch(`${s.base}/healthz`)).json(), { ok: true, dryRun: true, db: 'sqlite' });
  });

  it('GET /api/config exposes dry-run and default recipient', async () => {
    assert.deepEqual(await (await fetch(`${s.base}/api/config`)).json(), { dryRun: true, defaultRecipient: 'fltdocs@example.com' });
  });

  it('GET /api/forms and /api/forms/:id', async () => {
    const { forms } = await (await fetch(`${s.base}/api/forms`)).json();
    assert.deepEqual(forms.map((f) => f.id), ['cdc-attachment-a', 'tech-log-form1']);
    const def = await (await fetch(`${s.base}/api/forms/tech-log-form1`)).json();
    assert.equal(def.fields.length, 281);
    assert.equal((await fetch(`${s.base}/api/forms/nope`)).status, 404);
  });

  it('GET /api/forms/:id/template.pdf serves the blank template', async () => {
    const res = await fetch(`${s.base}/api/forms/tech-log-form1/template.pdf`);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  });

  it('POST /render returns a filled PDF for both forms', async () => {
    for (const [id, values] of [['cdc-attachment-a', cdcValues()], ['tech-log-form1', form1Values()]]) {
      const res = await s.post(`/api/forms/${id}/render`, { values });
      assert.equal(res.status, 200, id);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      const doc = await PDFDocument.load(await res.arrayBuffer());
      assert.equal(doc.getPageCount(), 1);
    }
  });

  it('POST /render validates input', async () => {
    const res = await s.post('/api/forms/cdc-attachment-a/render', { values: { passenger_name: 'Only Name' } });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.ok(body.errors.includes('signature is required'));
  });

  it('POST /submit in DRY_RUN records the submission without emailing', async () => {
    const res = await s.post('/api/forms/cdc-attachment-a/submit', { values: cdcValues(), recipients: 'ops@example.com' });
    const out = await res.json();
    assert.equal(res.status, 200);
    assert.equal(out.dryRun, true);
    assert.deepEqual(out.to, ['ops@example.com', 'fltdocs@example.com']);
    assert.equal(out.filename, 'cdc-attachment-a-N123AB-2026-11-03-Jane-Testpassenger.pdf');

    const sub = await s.repo.getSubmission(out.submissionId);
    assert.equal(sub.status, 'submitted');
    assert.equal(sub.tail, 'N123AB');
    assert.deepEqual(sub.data.signature, { signed: true });
    assert.equal(sub.pdfSha256, out.pdfSha256);
    const audit = await s.repo.listAudit({ entityType: 'submission', entityId: out.submissionId });
    assert.equal(audit[0].action, 'submission.dry_run');
  });

  it('POST /submit can skip the default recipient', async () => {
    const out = await (
      await s.post('/api/forms/tech-log-form1/submit', { values: form1Values(), recipients: 'ops@example.com', includeDefaultRecipient: false })
    ).json();
    assert.deepEqual(out.to, ['ops@example.com']);
  });

  it('rejects malformed JSON and unknown routes', async () => {
    const bad = await fetch(`${s.base}/api/forms/cdc-attachment-a/render`, { method: 'POST', body: '{nope' });
    assert.equal(bad.status, 400);
    assert.equal((await fetch(`${s.base}/api/nothing`)).status, 404);
  });

  it('serves the static UI and blocks path traversal', async () => {
    const index = await fetch(`${s.base}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /Ready 4 Forms/);
    assert.equal((await fetch(`${s.base}/fill.js`)).status, 200);
    assert.equal((await fetch(`${s.base}/..%2fpackage.json`)).status, 404);
  });
});

describe('HTTP app (live Postmark, mocked)', () => {
  let s;
  const sent = [];
  before(async () => {
    const fetchImpl = async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ErrorCode: 0, MessageID: 'pm-1' }), { status: 200 });
    };
    s = await startServer({ POSTMARK_SERVER_TOKEN: 'test-token-not-real', MAIL_FROM: 'forms@example.com' }, { fetchImpl });
  });
  after(() => s.close());

  it('emails the PDF and marks the submission emailed', async () => {
    const out = await (await s.post('/api/forms/cdc-attachment-a/submit', { values: cdcValues(), recipients: ['ops@example.com'] })).json();
    assert.equal(out.dryRun, false);
    assert.equal(out.messageId, 'pm-1');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.To, 'ops@example.com');
    assert.equal(sent[0].body.Subject, 'CDC Attachment A - Jane Testpassenger - 2026-11-03');
    const pdf = Buffer.from(sent[0].body.Attachments[0].Content, 'base64');
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    assert.equal((await s.repo.getSubmission(out.submissionId)).status, 'emailed');
  });

  it('requires a recipient when no default is configured', async () => {
    const res = await s.post('/api/forms/cdc-attachment-a/submit', { values: cdcValues() });
    assert.equal(res.status, 400);
  });
});
