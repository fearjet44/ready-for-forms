import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry, validateFormDefinition } from '../src/forms/registry.js';
import { expandPrefix, resolveSerialScheme, scopeDefaults, serialConfigErrors, serialDataErrors } from '../src/forms/serial.js';
import { stampSerial } from '../src/pdf/stamp.js';
import { createRepository } from '../src/storage/index.js';
import { submitForm } from '../src/submit.js';
import { form1Values } from './fixtures/values.js';
import { createAuthClient, hexText, pageContent, seedUser, silentLogger } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);
const form1 = registry.get('tech-log-form1');

describe('serial scheme', () => {
  it('derives the per-tail prefix from the tail and strips tail-only prefix when global', () => {
    assert.equal(expandPrefix('{tail:3} ', 'N602AB'), '2AB ');
    assert.equal(expandPrefix('{tail:3} ', 'N123AB'), '3AB ');
    assert.equal(expandPrefix('{tail}-', 'N999ZZ'), 'N999ZZ-');
    assert.equal(expandPrefix('TL-{tail:3}', 'global'), 'TL-');
    assert.deepEqual(scopeDefaults(form1.def, 'N602AB'), { prefix: '2AB ', padding: 6, startNumber: 1 });
    assert.deepEqual(scopeDefaults(form1.def, 'global'), { prefix: '', padding: 6, startNumber: 1 });
    assert.equal(resolveSerialScheme(form1.def, null), 'per-tail');
    assert.equal(resolveSerialScheme(form1.def, 'global'), 'global');
  });

  it('needs a valid tail before a serial can be issued', () => {
    assert.deepEqual(serialDataErrors(form1.def, { tail: 'N123AB' }), []);
    assert.match(serialDataErrors(form1.def, {})[0], /tail is required to issue a serial number/);
    assert.match(serialDataErrors(form1.def, { tail: 'N1 23' })[0], /tail must be 1-10 letters/);
    assert.match(serialDataErrors(form1.def, { tail: 'global' })[0], /tail must be 1-10 letters/);
    assert.deepEqual(serialDataErrors({ serial: { scheme: 'global', stamp: { rect: [0, 0, 1, 1] } } }, {}), []);
  });

  it('rejects broken serial and signing config at load time', () => {
    const base = { id: 'x', title: 'X', template: 't.pdf', fields: [{ name: 'tail', type: 'input', widget: 'text', source: 'data' }] };
    assert.deepEqual(serialConfigErrors({ ...base, serial: { scheme: 'global', stamp: { rect: [1, 2, 3, 4] } } }), []);
    const errors = serialConfigErrors({ ...base, serial: { scheme: 'per-tail', scopeField: 'nope', padding: 40, stamp: {} } });
    assert.ok(errors.some((e) => e.includes('scopeField "nope"')));
    assert.ok(errors.some((e) => e.includes('padding')));
    assert.ok(errors.some((e) => e.includes('stamp.rect')));
    assert.throws(() => validateFormDefinition({ ...base, signing: { field: 'tail' } }), /signing.field must name a signature field/);
  });

  it('stamps DRAFT before signing and the issued serial after', async () => {
    const blank = Buffer.from(form1.templateBytes);
    const draft = await pageContent(await stampSerial(blank, form1.def.serial.stamp));
    assert.ok(draft.includes(hexText('DRAFT')));
    const signed = await pageContent(await stampSerial(blank, form1.def.serial.stamp, '2AB 000123'));
    assert.ok(signed.includes(hexText('2AB 000123')));
    assert.ok(!signed.includes(hexText('DRAFT')));
  });
});

describe('serials over HTTP (Form 1)', () => {
  let base;
  let server;
  let repo;
  let client;
  const post = (p, body) => client.post(p, body);
  const serials = () => repo.listSerials({ scope: 'N123AB' });

  before(async () => {
    const config = { ...loadConfig({}), outDir: mkdtempSync(path.join(tmpdir(), 'r4f-out-')) };
    repo = await createRepository({ dbPath: ':memory:' });
    await repo.migrate();
    for (const f of registry.list()) await repo.upsertForm(f);
    await seedUser(repo, { email: 'pilot@example.com', displayName: 'Test Pilot', role: 'pilot', pin: '1234' });
    server = createServer({ config, registry, repo, logger: silentLogger });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    client = createAuthClient(base);
    assert.equal((await client.login('pilot@example.com', 'long-test-passphrase')).status, 200);
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await repo.close();
  });

  it('preview shows DRAFT and never burns a number', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await post('/api/forms/tech-log-form1/render', { values: form1Values() });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-disposition'), /tech-log-form1-N123AB-DRAFT-2026-11-03\.pdf/);
      const content = await pageContent(new Uint8Array(await res.arrayBuffer()));
      assert.ok(content.includes(hexText('DRAFT')));
    }
    assert.equal(await repo.getSerialScope('N123AB'), null);
    assert.deepEqual(await serials(), []);
  });

  it('a rejected sign attempt (no Returning signature, no tail) burns no number', async () => {
    const { return_signature: _sig, ...unsigned } = form1Values();
    const r1 = await post('/api/forms/tech-log-form1/submit', { values: unsigned, pin: '1234', intentConfirmed: true });
    assert.equal(r1.status, 400);
    assert.match((await r1.json()).error, /return_signature is required to sign/);
    const { tail: _tail, ...noTail } = form1Values();
    const r2 = await post('/api/forms/tech-log-form1/submit', { values: noTail, pin: '1234', intentConfirmed: true });
    assert.equal(r2.status, 400);
    assert.match((await r2.json()).error, /tail is required to issue a serial number/);
    assert.deepEqual(await serials(), []);
    assert.equal((await repo.listSubmissions({ formId: 'tech-log-form1' })).length, 0);
  });

  it('signing issues the next serial, stamps it, and links it to the submission', async () => {
    const out = await (await post('/api/forms/tech-log-form1/submit', { values: form1Values(), to: '', pin: '1234', intentConfirmed: true })).json();
    assert.equal(out.serial, '3AB 000001');
    assert.equal(out.subject, 'Tech Log Form 1 - N123AB - 3AB 000001 - 2026-11-03');
    assert.equal(out.filename, 'tech-log-form1-N123AB-3AB-000001-2026-11-03.pdf');
    const content = await pageContent(Buffer.from(out.pdfBase64, 'base64'));
    assert.ok(content.includes(hexText('3AB 000001')));
    assert.ok(!content.includes(hexText('DRAFT')));

    const [serial] = await serials();
    assert.deepEqual([serial.number, serial.formatted, serial.submissionId, serial.status], [1, '3AB 000001', out.submissionId, 'issued']);
    const sub = await repo.getSubmission(out.submissionId);
    assert.equal(sub.pdfSha256, out.pdfSha256);
    assert.deepEqual(sub.data.return_signature, { signed: true });
    const scopeAudit = await repo.listAudit({ entityType: 'serial_scope', entityId: 'N123AB' });
    assert.deepEqual(scopeAudit.map((a) => a.action), ['serial_scope.create']);
    const subAudit = await repo.listAudit({ entityType: 'submission', entityId: out.submissionId });
    assert.equal(subAudit[0].details.serial, '3AB 000001');
  });

  it('drafts after a signed page still burn nothing; the next signature gets the next number', async () => {
    await post('/api/forms/tech-log-form1/render', { values: form1Values() });
    assert.equal((await serials()).length, 1);
    const out = await (await post('/api/forms/tech-log-form1/submit', { values: form1Values(), pin: '1234', intentConfirmed: true })).json();
    assert.equal(out.serial, '3AB 000002');
    assert.deepEqual((await serials()).map((s) => s.number), [1, 2]);
  });

  it('uses the per-tail START and prefix when the tail was configured first', async () => {
    await repo.configureSerialScope({ scope: 'N999ZZ', prefix: '9ZZ ', padding: 4, startNumber: 500 });
    const out = await (await post('/api/forms/tech-log-form1/submit', { values: { ...form1Values(), tail: 'n999zz' }, pin: '1234', intentConfirmed: true })).json();
    assert.equal(out.serial, '9ZZ 0500');
    assert.equal((await repo.getSerialScope('N999ZZ')).nextNumber, 501);
  });

  it('voids (never reuses) a number whose stamp fails after it was issued', async () => {
    const broken = { ...form1, def: { ...form1.def, serial: { ...form1.def.serial, stamp: { page: 9, rect: [0, 0, 10, 10] } } } };
    const values = { ...form1Values(), tail: 'N321CD' };
    await assert.rejects(submitForm({ form: broken, body: { values, intentConfirmed: true }, config: loadConfig({}), repo }));
    const [serial] = await repo.listSerials({ scope: 'N321CD' });
    assert.equal(serial.status, 'void');
    assert.equal(serial.voidReason, 'PDF stamp failed after issue');
    assert.equal((await repo.getSubmission(serial.submissionId)).status, 'void');
  });
});
