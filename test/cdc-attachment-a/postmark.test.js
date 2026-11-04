// Ported from AB-Jets/cdc-attestation test/postmark.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadConfig } from '../../src/config.js';
import { deliver, sendMail } from '../../src/mail/deliver.js';
import { sample, messageFor } from './fixtures.js';

const PM = { DRY_RUN: '0', MAIL_PROVIDER: 'postmark', POSTMARK_SERVER_TOKEN: 'pm-test-token', MAIL_FROM: 'forms@example.com', MAIL_BCC: 'archive@example.com' };
async function withFetch(impl, fn) {
  const orig = globalThis.fetch; const calls = [];
  globalThis.fetch = async (u, o) => { calls.push({ u: String(u), o }); return impl(u, o); };
  try { await fn(calls); } finally { globalThis.fetch = orig; }
}
const ok = () => new Response(JSON.stringify({ ErrorCode: 0, Message: 'OK', MessageID: 'm1' }), { status: 200 });
const pdf = Buffer.from('%PDF-1.7 fake');

test('postmark: request shape (endpoint, headers, stream, from/to/bcc/subject, base64 pdf attachment)', async () => {
  await withFetch(ok, async (calls) => {
    const m = messageFor({ ...sample(), to: 'ops@example.com, fc@example.com' });
    const r = await deliver(loadConfig(PM), m, pdf);
    assert.deepEqual(r.emailed, ['ops@example.com', 'fc@example.com']); assert.equal(calls.length, 1);
    const { u, o } = calls[0]; assert.equal(u, 'https://api.postmarkapp.com/email'); assert.equal(o.method, 'POST');
    assert.equal(o.headers['X-Postmark-Server-Token'], 'pm-test-token'); assert.equal(o.headers.Accept, 'application/json'); assert.equal(o.headers['Content-Type'], 'application/json');
    const b = JSON.parse(o.body);
    assert.equal(b.From, 'forms@example.com'); assert.equal(b.To, 'ops@example.com, fc@example.com'); assert.equal(b.Bcc, 'archive@example.com');
    assert.equal(b.Subject, 'CDC Attestation – N999ZZ – 2026-11-02 – EGGW'); assert.equal(b.MessageStream, 'outbound');
    assert.deepEqual(b.Attachments, [{ Name: 'CDC-Attestation_N999ZZ_2026-11-02_EGGW_Test-Pilot.pdf', Content: pdf.toString('base64'), ContentType: 'application/pdf' }]);
    assert.match(b.TextBody, /retain at least 42 days/);
  });
});
test('postmark: custom transactional stream honored; no Bcc key when MAIL_BCC unset', async () => {
  await withFetch(ok, async (calls) => {
    await sendMail(loadConfig({ ...PM, MAIL_BCC: '', POSTMARK_MESSAGE_STREAM: 'cdc-transactional' }), messageFor(sample()), pdf);
    const b = JSON.parse(calls[0].o.body); assert.equal(b.MessageStream, 'cdc-transactional'); assert.ok(!('Bcc' in b));
  });
});
test('postmark: missing env refuses to send (no fetch)', async () => {
  const cfg = loadConfig({ DRY_RUN: '0', MAIL_PROVIDER: 'postmark' });
  assert.deepEqual(cfg.missing, ['MAIL_FROM', 'POSTMARK_SERVER_TOKEN']);
  await withFetch(ok, async (calls) => { const r = await deliver(cfg, messageFor(sample()), pdf); assert.match(r.error, /not configured/); assert.equal(calls.length, 0); });
});
test('postmark: broadcast stream rejected', async () => {
  const warn = console.warn; console.warn = () => {};
  try {
    const cfg = loadConfig({ ...PM, POSTMARK_MESSAGE_STREAM: 'broadcast' });
    assert.ok(cfg.missing.some((m) => m.startsWith('POSTMARK_MESSAGE_STREAM')));
    await withFetch(ok, async (calls) => { await deliver(cfg, messageFor(sample()), pdf); assert.equal(calls.length, 0); });
  } finally { console.warn = warn; }
  assert.deepEqual(loadConfig(PM).missing, []);
  assert.equal(loadConfig(PM).postmarkStream, 'outbound');
});
test('postmark: error codes map to clear non-PII messages', async () => {
  const error = console.error; console.error = () => {};
  try {
    for (const [code, http, re] of [[10, 401, /server token/], [300, 422, /Invalid email request/], [406, 422, /inactive/], [412, 422, /pending approval/], [999, 500, /send failed \(HTTP 500\)/]]) {
      await withFetch(() => new Response(JSON.stringify({ ErrorCode: code, Message: 'Recipient ops@example.com something' }), { status: http }), async () => {
        const r = await deliver(loadConfig(PM), messageFor(sample()), pdf);
        assert.match(r.error, re); assert.match(r.error, /^Email failed/); assert.doesNotMatch(r.error, /@|Test Pilot/);
      });
    }
  } finally { console.error = error; }
});
test('postmark: dry run sends nothing', async () => {
  await withFetch(ok, async (calls) => {
    const r = await deliver({ ...loadConfig({ ...PM, DRY_RUN: '1' }), outDir: fs.mkdtempSync('/tmp/cdc-pm-') }, messageFor(sample()), pdf);
    assert.ok(r.dryRun); assert.equal(calls.length, 0);
  });
});
test('unknown MAIL_PROVIDER is reported as missing config in live mode', () => {
  assert.ok(loadConfig({ DRY_RUN: '0', MAIL_PROVIDER: 'sendgrid', MAIL_FROM: 'a@b.co' }).missing.some((m) => m.startsWith('MAIL_PROVIDER')));
});
