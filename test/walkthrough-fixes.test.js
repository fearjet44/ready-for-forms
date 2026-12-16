import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { totpAt } from '../src/auth/mfa.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { DEFAULT_SIGNING_INTENT, resolveEffectiveSigning } from '../src/forms/signing.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import { syncDefaultSigning } from '../public/builder/builder-logic.js';
import {
  SUBMIT_LABEL_DRY,
  SUBMIT_LABEL_LIVE,
  SUBMIT_LABEL_LIVE_LOCAL,
  fillPageLabels,
  submitLabel,
  validateRecipientList,
} from '../public/logic.js';
import { batchBackends } from './batch/backends.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';
import { fakeSignaturePng } from './fixtures/values.js';

async function makeBlankPdf() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([612, 792]);
  return Buffer.from(await doc.save());
}

const ALL_HTML_PAGES = [
  '../public/index.html',
  '../public/login.html',
  '../public/reset-password.html',
  '../public/mfa.html',
  '../public/account.html',
  '../public/fill.html',
  '../public/forms/cdc-attachment-a/index.html',
  '../public/batch/index.html',
  '../public/configure/index.html',
  '../public/vault/index.html',
  '../public/vault/form.html',
  '../public/delivery/index.html',
  '../public/builder/index.html',
  '../public/admin/index.html',
  '../public/records/index.html',
  '../public/logbook/index.html',
  '../public/guest.html',
  '../public/guest-links/index.html',
];

describe('Wave A pure logic helpers (#44, #50)', () => {
  it('resolveEffectiveSigning defaults custom forms with signature fields to PIN + intent', () => {
    const customDef = {
      id: 'operating-agreement',
      title: 'Operating Agreement',
      fields: [
        { name: 'member_name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [50, 700, 200, 20] },
        { name: 'sig', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [50, 100, 180, 40] },
      ],
    };
    const eff = resolveEffectiveSigning(customDef);
    assert.deepEqual(eff, { field: 'sig', requirePin: true, intent: DEFAULT_SIGNING_INTENT });

    // Explicit opt-out disables signing
    assert.equal(resolveEffectiveSigning({ ...customDef, signing: null }), null);
    assert.equal(resolveEffectiveSigning({ ...customDef, signing: false }), null);

    // Non-generic handler (e.g. passenger-signed cdc-attachment-a) is untouched
    assert.equal(resolveEffectiveSigning({ ...customDef, handler: 'cdc-attachment-a' }), null);

    // Multi-stage forms manage signing per stage
    assert.equal(
      resolveEffectiveSigning({ ...customDef, stages: [{ id: 's1', fields: ['member_name', 'sig'], signature: 'sig' }] }),
      null,
    );

    // Forms without signature fields stay unsigned
    assert.equal(
      resolveEffectiveSigning({ id: 'notes', title: 'Notes', fields: [{ name: 'body', type: 'input', widget: 'text' }] }),
      null,
    );
  });

  it('syncDefaultSigning auto-wires on signature add, reassigns on delete, and respects explicit opt-out', () => {
    const def = { id: 'test-drive', title: 'Test Drive', fields: [] };
    def.fields.push({ name: 'sig1', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [50, 50, 120, 30] });
    syncDefaultSigning(def);
    assert.equal(def.signing.field, 'sig1');
    assert.equal(def.signing.requirePin, true);
    assert.ok(def.signing.intent);

    // Adding a second signature field keeps first selection
    def.fields.push({ name: 'sig2', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [200, 50, 120, 30] });
    syncDefaultSigning(def);
    assert.equal(def.signing.field, 'sig1');

    // Deleting sig1 reassigns signing.field to sig2
    def.fields = def.fields.filter((f) => f.name !== 'sig1');
    syncDefaultSigning(def);
    assert.equal(def.signing.field, 'sig2');

    // Explicit opt-out is preserved while a signature field remains
    def.signing = null;
    syncDefaultSigning(def);
    assert.equal(def.signing, null);

    // Deleting the last signature field removes signing completely
    def.fields = [];
    syncDefaultSigning(def);
    assert.equal('signing' in def, false);
  });

  it('submitLabel adapts to email presence in live mode while keeping dry-run fail-safe (#50)', () => {
    assert.equal(submitLabel({ dryRun: false }), SUBMIT_LABEL_LIVE);
    assert.equal(submitLabel({ dryRun: false }, { hasRecipients: true }), SUBMIT_LABEL_LIVE);
    assert.equal(submitLabel({ dryRun: false }, { hasRecipients: false }), SUBMIT_LABEL_LIVE_LOCAL);
    assert.equal(submitLabel({ dryRun: true }, { hasRecipients: false }), SUBMIT_LABEL_DRY);
    assert.equal(submitLabel(undefined, { hasRecipients: false }), SUBMIT_LABEL_DRY);
  });

  it('validateRecipientList validates comma-separated emails and allows blank (#50)', () => {
    assert.equal(validateRecipientList('').ok, true);
    assert.deepEqual(validateRecipientList('a@example.com, b@example.org').to, ['a@example.com', 'b@example.org']);
    assert.equal(validateRecipientList('not-an-email').ok, false);
    assert.equal(validateRecipientList('a@example.com, bad@').ok, false);
    assert.equal(validateRecipientList('a@b.co, b@b.co, c@b.co, d@b.co, e@b.co, f@b.co').ok, false);
  });

  it('fillPageLabels gives neutral defaults for custom forms and honors overrides (#50)', () => {
    const plain = fillPageLabels({ id: 'custom-1', title: 'Custom' });
    assert.equal(plain.kicker, 'Form');
    assert.equal(plain.sendKicker, 'Review & Submit');
    assert.equal(plain.sendHeading, 'Finish & send');

    const signed = fillPageLabels({ id: 'agreement', title: 'Operating Agreement', signing: { field: 'sig' } });
    assert.equal(signed.kicker, 'Form');
    assert.equal(signed.sendKicker, 'Electronic Signature & Delivery');
    assert.equal(signed.sendHeading, 'Sign & finish');

    const categorized = fillPageLabels({ id: 'c1', title: 'C', category: 'Legal', kicker: 'Corporate Filing' });
    assert.equal(categorized.kicker, 'Corporate Filing');
  });
});

describe('HTML, accessibility, favicon, and UI contracts (#44-#54)', () => {
  it('serves a valid 200 image/x-icon at /favicon.ico (#54)', async () => {
    const server = createServer({ config: loadConfig({}), logger: silentLogger }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const res = await fetch(`${base}/favicon.ico`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/x-icon');
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(buf.readUInt16LE(0), 0);
      assert.equal(buf.readUInt16LE(2), 1);
      assert.equal(buf.readUInt16LE(4), 1);
      // Embedded PNG signature starts at offset 22
      assert.deepEqual(buf.subarray(22, 30), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('every HTML page links a favicon and has at most one <main> element (#53, #54)', async () => {
    for (const rel of ALL_HTML_PAGES) {
      const html = await readFile(new URL(rel, import.meta.url), 'utf8');
      assert.match(html, /<link rel="icon" href="\/apple-touch-icon\.png"/, `${rel} links favicon`);
      const mainCount = (html.match(/<main\b/gi) || []).length;
      assert.ok(mainCount <= 1, `${rel} has ${mainCount} <main> elements (expected <= 1)`);
    }
  });

  it('login, account, admin, fill, home, and vault pages enforce Wave A UX & a11y fixes', async () => {
    const loginHtml = await readFile(new URL('../public/login.html', import.meta.url), 'utf8');
    assert.match(loginHtml, /Setup code \(from your welcome email\)/);
    assert.doesNotMatch(loginHtml, /Bootstrap claim token \(from startup logs\)/);
    assert.match(loginHtml, /Signing PIN \(4–8 digits — can be set later, required before signing\)/);
    assert.match(loginHtml, /for="claimName">Administrator display name</);
    assert.match(loginHtml, /for="regName">Display name<span class="sr-only">/);

    const accountHtml = await readFile(new URL('../public/account.html', import.meta.url), 'utf8');
    assert.doesNotMatch(accountHtml, /Tech Log Form 1/);
    assert.match(accountHtml, /PIN-protected form/);
    assert.match(accountHtml, /id="mfaManualKeyDetails"/);
    assert.doesNotMatch(accountHtml, /id="mfaUriCode"/);
    assert.match(accountHtml, /id="recoverySavedAck"/);
    assert.match(accountHtml, /id="mfaReplaceConfirm"/);
    // All 5 Current password labels carry distinct sr-only context
    const curPwLabels = [...accountHtml.matchAll(/<label[^>]*>Current password(.*?)<\/label>/g)].map((m) => m[1]);
    assert.equal(curPwLabels.length, 5);
    assert.equal(new Set(curPwLabels).size, 5);

    // account.js must not use top-level await that blocks page load
    const accountJs = await readFile(new URL('../public/account.js', import.meta.url), 'utf8');
    assert.doesNotMatch(accountJs, /^authState\s*=\s*await\b/m);

    const adminHtml = await readFile(new URL('../public/admin/index.html', import.meta.url), 'utf8');
    assert.match(adminHtml, /id="uRoleAdminConfirm"/);

    const fillHtml = await readFile(new URL('../public/fill.html', import.meta.url), 'utf8');
    assert.doesNotMatch(fillHtml, /Serialized Operational Form/);
    assert.doesNotMatch(fillHtml, /Dispatch &amp; Return to Service Sign-Off/);

    const indexHtml = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
    assert.ok(indexHtml.indexOf('id="forms"') < indexHtml.indexOf('id="agentWelcomeCard"'), 'AI agent card appears after forms');
    assert.match(indexHtml, /<details id="agentWelcomeDetails">/);

    const vaultHtml = await readFile(new URL('../public/vault/index.html', import.meta.url), 'utf8');
    assert.doesNotMatch(vaultHtml, /Available in Vault/);
    assert.match(vaultHtml, /Inactive &amp; Staged Forms/);
  });
});

for (const backend of batchBackends()) {
  describe(`Wave A end-to-end API behavior (${backend.name})`, () => {
    it('custom Builder form with a signature field requires PIN + intent and records signer + signature SHA-256 (#44)', async () => {
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-wavea-forms-'));
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 14, 15, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: 'true', FORMS_DIR: tmpFormsDir });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo });
      const authService = createAuthService({ repo, config, clock });
      const admin = await seedMfaAdmin(repo, { email: 'wavea-admin@example.com', displayName: 'Wave Admin', pin: '1234' });
      const pilot = await seedUser(repo, { email: 'wavea-pilot@example.com', displayName: 'Wave Signer', role: 'pilot', pin: '5678' });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const adminC = createAuthClient(base);
        await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);
        const pilotC = createAuthClient(base);
        const pilotLogin = await pilotC.login(pilot.email, 'long-test-passphrase');
        assert.equal(pilotLogin.status, 200);

        // Upload blank PDF and save custom form WITHOUT an explicit def.signing block
        const blankPdf = await makeBlankPdf();
        const up = await adminC.req('POST', '/api/admin/forms?id=test-drive-form&title=Test%20Drive%20Form', {
          body: blankPdf,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(up.status, 201);
        const staged = await up.json();
        const def = structuredClone(staged.def);
        def.fields.push(
          { name: 'full_name', label: 'Full Name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 680, 220, 20], required: true },
          { name: 'sign_date', label: 'Date', type: 'input', widget: 'date', source: 'overlay', page: 0, rect: [60, 640, 120, 20], required: true },
          { name: 'sig', label: 'Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [60, 120, 200, 50] },
        );
        delete def.signing;

        const saveRes = await adminC.put('/api/admin/forms/test-drive-form', { def });
        assert.equal(saveRes.status, 200);
        const saved = await saveRes.json();
        assert.equal(saved.def.signing?.field, 'sig');
        assert.equal(saved.def.signing?.requirePin, true);

        assert.equal((await adminC.post('/api/admin/vault/forms/test-drive-form/activate', {})).status, 200);

        // GET /api/forms/:id exposes signing so /fill.html renders intent + PIN
        const formRes = await pilotC.get('/api/forms/test-drive-form');
        assert.equal(formRes.status, 200);
        const formJson = await formRes.json();
        assert.equal(formJson.signing?.field, 'sig');
        assert.equal(formJson.signing?.requirePin, true);

        // Submitting without intent or PIN is rejected
        const noIntentRes = await pilotC.post('/api/forms/test-drive-form/submit', {
          values: { full_name: 'Justin Test', sign_date: '2026-12-14', sig: fakeSignaturePng() },
        });
        assert.equal(noIntentRes.status, 400);

        const noPinRes = await pilotC.post('/api/forms/test-drive-form/submit', {
          values: { full_name: 'Justin Test', sign_date: '2026-12-14', sig: fakeSignaturePng() },
          intentConfirmed: true,
        });
        assert.equal(noPinRes.status, 400);

        const wrongPinRes = await pilotC.post('/api/forms/test-drive-form/submit', {
          values: { full_name: 'Justin Test', sign_date: '2026-12-14', sig: fakeSignaturePng() },
          intentConfirmed: true,
          pin: '0000',
        });
        assert.equal(wrongPinRes.status, 401);

        // Submitting with valid PIN + intent + signature records full signing evidence
        const okRes = await pilotC.post('/api/forms/test-drive-form/submit', {
          values: { full_name: 'Justin Test', sign_date: '2026-12-14', sig: fakeSignaturePng() },
          intentConfirmed: true,
          pin: '5678',
        });
        assert.equal(okRes.status, 200);
        const okJson = await okRes.json();
        assert.ok(okJson.submissionId);

        const recRes = await pilotC.get(`/api/records/${okJson.submissionId}`);
        assert.equal(recRes.status, 200);
        const { record } = await recRes.json();
        assert.equal(record.signerName, 'Wave Signer');
        assert.ok(record.signedAt, 'signedAt is recorded');
        assert.match(record.signatureSha256 || '', /^[0-9a-f]{64}$/, 'signatureSha256 is recorded');
        assert.equal(record.signatureIntent, DEFAULT_SIGNING_INTENT);

        // Explicit signing: null opt-out via edit-by-copy + replace v2 allows unsigned submission without PIN
        const copyRes = await adminC.post('/api/admin/vault/forms/test-drive-form/copy', {});
        assert.equal(copyRes.status, 201);
        const { draftId, def: copiedDef } = await copyRes.json();
        const optOutDef = structuredClone(copiedDef);
        optOutDef.signing = null;
        const optOutSave = await adminC.put(`/api/admin/forms/${draftId}`, { def: optOutDef });
        assert.equal(optOutSave.status, 200);
        const repRes = await adminC.post(`/api/admin/vault/forms/${draftId}/publish`, {
          mode: 'replace',
          replaceFormId: 'test-drive-form',
        });
        assert.equal(repRes.status, 200);
        assert.equal((await repRes.json()).version, 2);

        const optOutForm = await (await pilotC.get('/api/forms/test-drive-form')).json();
        assert.equal(optOutForm.signing, null);
        const optOutSub = await pilotC.post('/api/forms/test-drive-form/submit', {
          values: { full_name: 'Unsigned Draft', sign_date: '2026-12-14', sig: fakeSignaturePng() },
        });
        assert.equal(optOutSub.status, 200);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });

    it('restores pending MFA enrollment across page reloads without rotating the secret (#46)', async () => {
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 14, 15, 30, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY });
      const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);
      const authService = createAuthService({ repo, config, clock });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const client = createAuthClient(base);
        const claim = await client.post('/api/auth/claim-admin', {
          email: 'reload-admin@example.com',
          displayName: 'Reload Admin',
          password: 'very-long-admin-password',
        });
        assert.equal(claim.status, 201);

        const meBefore = await (await client.get('/api/auth/me')).json();
        assert.equal(meBefore.mfaEnrollmentPending, false);

        const pendingNone = await (await client.get('/api/auth/mfa/enroll/pending')).json();
        assert.equal(pendingNone.pending, false);

        const started = await (await client.post('/api/auth/mfa/enroll/start', { currentPassword: 'very-long-admin-password' })).json();
        assert.ok(started.secret);
        assert.ok(started.qrDataUrl);

        // Simulate reload: /api/auth/me reports pending, and /enroll/pending restores the exact same secret & QR
        const mePending = await (await client.get('/api/auth/me')).json();
        assert.equal(mePending.mfaEnrollmentPending, true);

        const resumed = await (await client.get('/api/auth/mfa/enroll/pending')).json();
        assert.equal(resumed.pending, true);
        assert.equal(resumed.secret, started.secret);
        assert.equal(resumed.qrDataUrl, started.qrDataUrl);

        // Confirm with a TOTP code derived from the resumed secret
        const code = totpAt(resumed.secret, Math.floor(nowMs / 30_000));
        const confirm = await client.post('/api/auth/mfa/enroll/confirm', { code });
        assert.equal(confirm.status, 200);
        const confirmBody = await confirm.json();
        assert.equal(confirmBody.recoveryCodes.length, 8);

        const meAfter = await (await client.get('/api/auth/me')).json();
        assert.equal(meAfter.mfaEnrollmentPending, false);
        assert.equal(meAfter.user.mfaEnabled, true);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });
  });
}
