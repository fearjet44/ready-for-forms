// Ported from AB-Jets/cdc-attestation test/app.test.js (Postmark is the only mail provider here).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { validate, subjectFor, fileNameFor } from '../../src/forms/cdc-attachment-a/validate.js';
import { buildPdf } from '../../src/forms/cdc-attachment-a/pdf.js';
import { parseEmails, validateRecipients, deliver, RECIPIENTS_ERROR } from '../../src/mail/deliver.js';
import { loadConfig } from '../../src/config.js';
import { createServer } from '../../src/app.js';
import { verifyTemplate } from '../../src/forms/registry.js';
import { createRepository } from '../../src/storage/index.js';
import { sample, form, registry, toBody, messageFor, PDFDocument } from './fixtures.js';
import { createAuthClient, hexText, pageContent, seedUser, silentLogger } from '../helpers.js';

const LIVE = { DRY_RUN: '0', MAIL_FROM: 'a@b.co', POSTMARK_SERVER_TOKEN: 'pm-test-token' };

test('operator subject and filename when tail+date+dep present', () => {
  const v = validate(sample()); assert.ok(v.ok, v.errors.join());
  assert.equal(subjectFor(v.data), 'CDC Attestation – N999ZZ – 2026-11-02 – EGGW');
  assert.equal(fileNameFor(v.data), 'CDC-Attestation_N999ZZ_2026-11-02_EGGW_Test-Pilot.pdf');
});
test('generic subject fallback when flight fields empty', () => {
  const v = validate({ ...sample(), tail: '', date: '', depAirport: '', arrAirport: '', role: '' }); assert.ok(v.ok, v.errors.join());
  assert.equal(subjectFor(v.data), 'CDC Attestation – Test Pilot – 2026-11-02');
  assert.equal(fileNameFor(v.data), 'CDC-Attestation_Test-Pilot_2026-11-02.pdf');
  const b = validate({ ...sample(), tail: '', option: 'behalf', behalfOf: 'Sample Minor' });
  assert.equal(subjectFor(b.data), 'CDC Attestation – Sample Minor – 2026-11-02');
  assert.equal(fileNameFor(b.data), 'CDC-Attestation_Sample-Minor_2026-11-02.pdf');
});
test('validate rejects bad input', () => {
  const v = validate({ ...sample(), depAirport: 'X', affirm: false, signature: 'nope', option: '' });
  assert.deepEqual(v.errors, ['departure airport', 'check exactly one option', 'truthfulness acknowledgement', 'signature']);
  assert.deepEqual(validate({ ...sample(), option: 'behalf', behalfOf: '' }).errors, ['name of person attested for']);
  assert.deepEqual(validate({ ...sample(), role: 'Captain' }).errors, ['role']);
});
test('email-to validation: one or many, blank allowed, bad rejected', () => {
  assert.deepEqual(parseEmails('a@b.co, c@d.org;e@f.aero'), ['a@b.co', 'c@d.org', 'e@f.aero']);
  assert.deepEqual(validateRecipients('a@b.co, c@d.org').errors, []);
  assert.deepEqual(validateRecipients('').errors, []);
  assert.deepEqual(validateRecipients('a@b.co, nope').errors, [RECIPIENTS_ERROR]);
  assert.notDeepEqual(validateRecipients(Array(6).fill('a@b.co').join(',')).errors, []);
});
test('config: DRY_RUN default on, DEFAULT_TO_EMAIL default/blank, mail env required live', () => {
  const c = loadConfig({}); assert.equal(c.dryRun, true); assert.equal(c.defaultTo, ''); assert.deepEqual(c.missing, []);
  assert.equal(loadConfig({ DEFAULT_TO_EMAIL: 'fltdocs@example.com' }).defaultTo, 'fltdocs@example.com');
  assert.deepEqual(loadConfig({ DRY_RUN: '0' }).missing, ['MAIL_FROM', 'POSTMARK_SERVER_TOKEN']);
  assert.deepEqual(loadConfig(LIVE).missing, []);
  assert.ok(!Object.keys(loadConfig({})).some((k) => /dropbox/i.test(k)));
});
test('official fillable Attachment A template is pinned', () => {
  assert.equal(crypto.createHash('sha256').update(form.templateBytes).digest('hex'), form.def.templateSha256);
  assert.equal(form.def.templateSha256, '034df6cad8418f19e6ff509bd2e5d7c1e55b56ed795f36ef0ebe3971b715a76e');
});
test('form.json maps to the real AcroForm names (Name, Selection, Name2, Name3, Signature, Date)', async () => {
  await verifyTemplate(form);
  const acro = form.def.fields.filter((f) => f.source === 'acroform').flatMap((f) => [].concat(f.acroName));
  assert.deepEqual(acro.sort(), ['Date', 'Name', 'Name2', 'Name3', 'Selection', 'Signature']);
  const broken = { ...form, def: { ...form.def, fields: form.def.fields.map((f) => (f.name === 'behalfOf' ? { ...f, acroName: 'Nope' } : f)) } };
  await assert.rejects(verifyTemplate(broken), /behalfOf: AcroForm field "Nope" not found/);
});
test('pdf is filled then FLATTENED: no AcroForm, 3 pages, signature image, values in content', async () => {
  const pdf = await buildPdf(form, validate(sample()).data, new Date('2026-11-02T15:00:00Z'));
  const d = await PDFDocument.load(pdf); assert.equal(d.getPageCount(), 3);
  assert.equal(d.getForm().getFields().length, 0);
  const raw = pdf.toString('latin1'); assert.doesNotMatch(raw, /\/AcroForm/); assert.doesNotMatch(raw, /\/FT\s*\/(Tx|Btn|Sig)/);
  assert.match(raw, /\/Subtype \/Image/);
});
test('filing record page carries flight fields, per-person role and attestee', async () => {
  const self = await pageContent(await buildPdf(form, validate(sample()).data, new Date('2026-11-02T15:00:00Z')), 2);
  for (const s of ['Tail: N999ZZ', 'Departure: EGGW', 'Role: PIC', 'Traveler: Test Pilot', 'Attested by: Test Pilot (self)', 'Submitted (UTC): 2026-11-02T15:00:00.000Z']) {
    assert.ok(self.includes(hexText(s)), s);
  }
  const behalf = await pageContent(await buildPdf(form, validate({ ...sample(), role: 'Passenger', option: 'behalf', behalfOf: 'Sample Minor', printedName: 'Sample Guardian' }).data), 2);
  for (const s of ['Role: Passenger', 'Traveler: Sample Minor', 'Attested by: Sample Guardian (authorized representative)']) assert.ok(behalf.includes(hexText(s)), s);
});
test('dry-run sends nothing and writes PDF', async () => {
  const outDir = fs.mkdtempSync('/tmp/cdc-'); let sent = 0;
  const r = await deliver({ ...loadConfig({}), outDir }, messageFor(sample()), Buffer.from('%PDF'), async () => { sent++; });
  assert.equal(sent, 0); assert.ok(r.dryRun); assert.deepEqual(r.wouldEmail, ['ops@example.com']); assert.ok(fs.existsSync(r.file));
});
test('live: refuses to send when mail env missing; sends when configured; blank to = download only', async () => {
  let sent = 0; const fake = async () => { sent++; }; const m = messageFor(sample());
  const r1 = await deliver(loadConfig({ DRY_RUN: '0' }), m, Buffer.from('%PDF'), fake); assert.match(r1.error, /not configured/); assert.equal(sent, 0);
  const r2 = await deliver(loadConfig(LIVE), m, Buffer.from('%PDF'), fake); assert.deepEqual(r2.emailed, ['ops@example.com']); assert.equal(sent, 1);
  const r3 = await deliver(loadConfig(LIVE), { ...m, to: [] }, Buffer.from('%PDF'), fake); assert.deepEqual(r3.emailed, []); assert.equal(sent, 1);
  const r4 = await deliver(loadConfig(LIVE), m, Buffer.from('%PDF'), async () => { throw new Error('x'); }); assert.match(r4.error, /Email failed/);
});

async function withServer(config, fn) {
  const repo = await createRepository({ dbPath: ':memory:' });
  await repo.migrate();
  for (const f of registry.list()) await repo.upsertForm(f);
  await seedUser(repo, { email: 'crew@example.com', displayName: 'Crew', role: 'pilot' });
  const s = createServer({ config, registry, repo, logger: silentLogger }).listen(0);
  await new Promise((r) => s.once('listening', r));
  const base = `http://127.0.0.1:${s.address().port}`;
  const client = createAuthClient(base);
  assert.equal((await client.login('crew@example.com', 'long-test-passphrase')).status, 200);
  try { await fn(base, client); } finally { await new Promise((r) => s.close(r)); await repo.close(); }
}
const SUBMIT = '/api/forms/cdc-attachment-a/submit';

test('server: config endpoint, session gate, PDF returned for download', async () => {
  const outDir = fs.mkdtempSync('/tmp/cdc-');
  await withServer({ ...loadConfig({ DEFAULT_TO_EMAIL: 'fltdocs@example.com' }), outDir }, async (u, client) => {
    assert.deepEqual(await (await fetch(u + '/api/config')).json(), {
      defaultTo: 'fltdocs@example.com',
      dryRun: true,
      mailReady: true,
      authRequired: true,
      setupRequired: false,
      selfRegistrationEnabled: false,
      selfRegistrationPinApplicable: false,
      branding: { orgName: null, hasLogo: false, logoUrl: null },
    });
    assert.equal((await fetch(u + SUBMIT, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(toBody(sample())) })).status, 401);
    const j = await (await client.post(SUBMIT, toBody(sample()))).json();
    assert.ok(j.dryRun); assert.equal(Buffer.from(j.pdfBase64, 'base64').subarray(0, 4).toString(), '%PDF');
    assert.equal(j.filename, 'CDC-Attestation_N999ZZ_2026-11-02_EGGW_Test-Pilot.pdf');
  });
});
test('server: live without mail env still returns PDF with error', async () => {
  await withServer(loadConfig({ DRY_RUN: '0' }), async (u, client) => {
    assert.equal((await (await fetch(u + '/api/config')).json()).mailReady, false);
    const r = await client.post(SUBMIT, toBody(sample())); const j = await r.json();
    assert.equal(r.status, 502); assert.match(j.error, /not configured/); assert.ok(j.pdfBase64);
  });
});
test('server: invalid submissions are rejected with the cdc-attestation error list', async () => {
  await withServer({ ...loadConfig({}), outDir: fs.mkdtempSync('/tmp/cdc-') }, async (u, client) => {
    const r = await client.post(SUBMIT, toBody({ ...sample(), option: '', to: 'nope' }));
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, `Check: check exactly one option, ${RECIPIENTS_ERROR}`);
  });
});
