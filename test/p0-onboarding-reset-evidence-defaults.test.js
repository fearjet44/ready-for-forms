import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { totpAt } from '../src/auth/mfa.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import { createGuestService } from '../src/guest/service.js';
import {
  resolveClaimDisplayName,
  validateClaimStepCreds,
  validateClaimStepProfile,
} from '../public/login-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';

function mxReportValues(overrides = {}) {
  return {
    operatorName: 'Testflight Aviation LLC',
    operatorCertificate: 'OpSpec D095 / 135-TEST-01',
    tail: 'N701EV',
    makeModel: 'CL-600-2B16 (604)',
    aircraftSerial: '5501',
    station: 'KAPA',
    discoveredDate: '2026-12-03',
    discoveredTime: '07:40',
    phasePreflight: true,
    ataChapter: '34-41',
    discrepancy: 'Weather radar WX FAIL on both MFDs during preflight self-test.',
    reporterName: 'Pilot Evidence',
    reporterCertificate: 'ATP 3999001',
    picNotified: true,
    reporterSignature: fakeSignaturePng(),
    ...overrides,
  };
}
import {
  createAuthClient,
  hexText,
  loginAdminWithMfa,
  pageContent,
  seedMfaAdmin,
  seedUser,
  silentLogger,
  TEST_MFA_KEY,
} from './helpers.js';

const REAL_FORMS_DIR = new URL('../forms/', import.meta.url).pathname;

async function makeBlankPdfWithAnonymousAuthor() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([612, 792]);
  doc.setAuthor('anonymous');
  return Buffer.from(await doc.save());
}

describe('P0 onboarding wizard pure logic & HTML/JS contracts (#63, #58)', () => {
  it('validates multi-step claim wizard inputs cleanly', () => {
    assert.equal(validateClaimStepCreds({ email: 'bad', password: 'longenoughpassword', confirmPassword: 'longenoughpassword' }).ok, false);
    assert.equal(validateClaimStepCreds({ email: 'a@example.com', password: 'short', confirmPassword: 'short' }).ok, false);
    assert.equal(validateClaimStepCreds({ email: 'a@example.com', password: 'longenoughpassword', confirmPassword: 'mismatchpassword' }).ok, false);
    assert.deepEqual(
      validateClaimStepCreds({ email: ' admin@example.com ', password: 'very-strong-password', confirmPassword: 'very-strong-password' }),
      { ok: true, value: { email: 'admin@example.com', password: 'very-strong-password' } },
    );

    assert.equal(resolveClaimDisplayName({ fullName: 'Justin Hagemeier', displayName: '' }), 'Justin Hagemeier');
    assert.equal(resolveClaimDisplayName({ fullName: 'Justin Hagemeier', displayName: 'Chief Pilot' }), 'Chief Pilot');
    assert.equal(validateClaimStepProfile({ fullName: '', displayName: '' }).ok, false);
    assert.equal(validateClaimStepProfile({ fullName: 'Justin', displayName: '', pin: '12' }).ok, false);
    assert.deepEqual(
      validateClaimStepProfile({ fullName: ' Justin Hagemeier ', displayName: '', pin: '2468' }),
      { ok: true, value: { fullName: 'Justin Hagemeier', displayName: 'Justin Hagemeier', pin: '2468' } },
    );
  });

  it('enforces multi-step onboarding, forgot-password, reset-password, and account escape hatches in markup', async () => {
    const loginHtml = await readFile(new URL('../public/login.html', import.meta.url), 'utf8');
    assert.match(loginHtml, /id="showForgotBtn"/);
    assert.match(loginHtml, /id="forgotForm"/);
    assert.match(loginHtml, /id="claimWizard"/);
    assert.match(loginHtml, /id="claimStepCodeForm"/);
    assert.match(loginHtml, /id="claimStepCredsForm"[^>]*autocomplete="on"/);
    assert.match(loginHtml, /id="claimStepProfileForm"/);
    assert.match(loginHtml, /id="claimFullName"[^>]*autocomplete="name"/);
    assert.match(loginHtml, /id="claimStepMfa"/);
    assert.match(loginHtml, /id="claimMfaSignOutBtn"/);
    assert.match(loginHtml, /id="claimMfaForgotBtn"/);

    const loginJs = await readFile(new URL('../public/login.js', import.meta.url), 'utf8');
    assert.doesNotMatch(loginJs, /(?:^|\n)(?:(?:const|let|var)\s+[^;\n]*=\s*)?(?:await|for\s+await)\b/);
    assert.match(loginJs, /PasswordCredential/);
    assert.match(loginJs, /\/api\/auth\/claim-admin\/verify-code/);
    assert.match(loginJs, /\/api\/auth\/password-reset\/request/);

    const resetHtml = await readFile(new URL('../public/reset-password.html', import.meta.url), 'utf8');
    assert.match(resetHtml, /id="resetForm"/);
    assert.match(resetHtml, /id="newPassword"[^>]*autocomplete="new-password"/);
    assert.doesNotMatch(resetHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);

    const resetJs = await readFile(new URL('../public/reset-password.js', import.meta.url), 'utf8');
    assert.match(resetJs, /history\.replaceState/);
    assert.match(resetJs, /\/api\/auth\/password-reset\/confirm/);

    const accountHtml = await readFile(new URL('../public/account.html', import.meta.url), 'utf8');
    assert.match(accountHtml, /id="mfaAccountContext"/);
    assert.match(accountHtml, /id="mfaPendingExpiresNote"/);
    assert.match(accountHtml, /id="mfaEnrollSignOutBtn"/);
    assert.match(accountHtml, /id="mfaEnrollForgotBtn"/);

    const indexHtml = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
    assert.match(indexHtml, /<section id="batchSection"[^>]*\bhidden\b/);
    const navJs = await readFile(new URL('../public/nav.js', import.meta.url), 'utf8');
    assert.match(navJs, /features\?\.batch !== false/);
    assert.match(navJs, /features\?\.logbook !== false/);
  });
});

for (const backend of batchBackends()) {
  describe(`P0 #63 (onboarding & forgot-password), #56 (PDF evidence), and #58 (workspace defaults) (${backend.name})`, () => {
    it('supports step-1 verify-code, forgot-password reset, BCC isolation, stuck-at-2FA recovery, and MFA preservation (#63)', async () => {
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-p0-reset-'));
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 15, 18, 0, 0);
      const clock = () => new Date(nowMs);
      const sentEmails = [];
      const sendSpy = async (cfg, msg) => {
        sentEmails.push({ ...msg, mailBcc: cfg.mailBcc });
        return { id: `reset-${sentEmails.length}` };
      };
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: '0',
        MAIL_PROVIDER: 'postmark',
        POSTMARK_SERVER_TOKEN: 'pm-test',
        MAIL_FROM: 'forms@r4forms.com',
        MAIL_BCC: 'archive@r4forms.com',
        PUBLIC_URL: 'https://demo.r4forms.com',
        ADMIN_CLAIM_TOKEN: 'setup-code-9876',
        FORMS_DIR: tmpFormsDir,
      });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo });
      const authService = createAuthService({ repo, config, clock });
      const server = createServer({ config, registry, repo, authService, send: sendSpy, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const c = createAuthClient(base);

        // Step 1 verify-code: rejects wrong code, accepts right code WITHOUT consuming it
        const badCode = await c.post('/api/auth/claim-admin/verify-code', { claimToken: 'wrong-code' });
        assert.equal(badCode.status, 403);
        const goodCode = await c.post('/api/auth/claim-admin/verify-code', { claimToken: 'setup-code-9876' });
        assert.equal(goodCode.status, 200);
        assert.equal((await goodCode.json()).ok, true);

        // Step 3 claims initial admin seat cleanly using the verified setup code
        const claim = await c.post('/api/auth/claim-admin', {
          claimToken: 'setup-code-9876',
          email: 'owner@acme.example',
          displayName: 'Justin Owner',
          password: 'lost-generated-passphrase',
        });
        assert.equal(claim.status, 201);

        // Verify password-manager lost-password scenario BEFORE completing MFA enrollment:
        // Admin signs out (or gets stuck at /account.html#mfa) -> requests password reset -> resets -> logs in -> resumes MFA enrollment!
        const rUnknown = await c.post('/api/auth/password-reset/request', { email: 'nobody@acme.example' });
        assert.equal(rUnknown.status, 200);
        assert.equal(sentEmails.length, 0);

        const rKnown = await c.post('/api/auth/password-reset/request', { email: 'owner@acme.example' });
        assert.equal(rKnown.status, 200);
        assert.equal((await rKnown.json()).message, (await rUnknown.json()).message);
        assert.equal(sentEmails.length, 1);
        assert.equal(sentEmails[0].skipBcc, true, 'reset emails must opt out of MAIL_BCC');

        const tokenMatch = sentEmails[0].text.match(/https:\/\/demo\.r4forms\.com\/reset-password\.html\?token=([^\s]+)/);
        assert.ok(tokenMatch, 'email contains signed reset URL');
        const rawToken = decodeURIComponent(tokenMatch[1]);

        // Audit log must never contain raw token or email
        const audits = await repo.listAudit({ entityType: 'user', limit: 20 });
        const serializedAudits = JSON.stringify(audits);
        assert.doesNotMatch(serializedAudits, new RegExp(rawToken));

        // Reject weak password on confirm
        const weak = await c.post('/api/auth/password-reset/confirm', { token: rawToken, newPassword: 'short' });
        assert.equal(weak.status, 400);

        // Confirm valid reset
        const confirm = await c.post('/api/auth/password-reset/confirm', {
          token: rawToken,
          newPassword: 'recovered-admin-passphrase',
        });
        assert.equal(confirm.status, 200);

        // Token cannot be reused
        const replay = await c.post('/api/auth/password-reset/confirm', {
          token: rawToken,
          newPassword: 'another-admin-passphrase',
        });
        assert.equal(replay.status, 400);

        // Old session was revoked; old password fails; new password logs in as admin and STILL requires MFA enrollment before /admin
        assert.equal((await c.get('/api/admin/users')).status, 401);
        assert.equal((await c.login('owner@acme.example', 'lost-generated-passphrase')).status, 401);
        assert.equal((await c.login('owner@acme.example', 'recovered-admin-passphrase')).status, 200);
        const meBeforeMfa = await (await c.get('/api/auth/me')).json();
        assert.equal(meBeforeMfa.user.role, 'admin');
        assert.equal(meBeforeMfa.mfaEnrollmentRequired, true);
        assert.equal((await c.get('/api/admin/users')).status, 403);

        // Complete MFA enrollment, then do another reset to verify enrolled MFA is NOT bypassed!
        const started = await (await c.post('/api/auth/mfa/enroll/start', { currentPassword: 'recovered-admin-passphrase' })).json();
        const totp = totpAt(started.secret, Math.floor(nowMs / 30_000));
        assert.equal((await c.post('/api/auth/mfa/enroll/confirm', { code: totp })).status, 200);
        assert.equal((await c.get('/api/admin/users')).status, 200);

        const c2 = createAuthClient(base);
        const r2 = await c2.post('/api/auth/password-reset/request', { email: 'owner@acme.example' }, { headers: { 'X-Forwarded-For': '198.51.100.20' } });
        assert.equal(r2.status, 200);
        const rawToken2 = decodeURIComponent(sentEmails[1].text.match(/token=([^\s]+)/)[1]);
        assert.equal((await c2.post('/api/auth/password-reset/confirm', { token: rawToken2, newPassword: 'third-admin-passphrase' })).status, 200);

        // Old MFA-verified admin session is now revoked; logging in with new password requires TOTP MFA challenge
        assert.equal((await c.get('/api/admin/users')).status, 401);
        const l2 = await c2.login('owner@acme.example', 'third-admin-passphrase');
        assert.equal(l2.status, 200);
        assert.equal((await l2.json()).mfaRequired, true);

        // When mail is unconfigured (dryRun / missing), reset endpoint returns enumeration-safe 503 BEFORE lookup
        const dryConfig = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: 'true', FORMS_DIR: tmpFormsDir });
        const dryAuth = createAuthService({ repo, config: dryConfig, clock });
        await assert.rejects(
          () => dryAuth.requestPasswordReset({ email: 'nobody@acme.example', baseUrl: 'https://demo.r4forms.com' }),
          (e) => e.status === 503 && e.code === 'mail_unconfigured',
        );
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });

    it('appends non-editable Electronic Signature Certificate page + sets Author metadata across single-stage, serialized, multi-stage, and guest PDFs (#56)', async () => {
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-p0-evid-'));
      cpSync(REAL_FORMS_DIR, tmpFormsDir, { recursive: true });
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 15, 19, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: 'true',
        PUBLIC_URL: 'https://demo.r4forms.com',
        FORMS_DIR: tmpFormsDir,
      });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: true });
      const authService = createAuthService({ repo, config, clock });
      const guestService = createGuestService({ repo, registry, config, logger: silentLogger, clock });

      const admin = await seedMfaAdmin(repo, { email: 'evid-admin@example.com', displayName: 'Justin Evidence', pin: '1234' });
      const pilot = await seedUser(repo, { email: 'evid-pilot@example.com', displayName: 'Pilot Evidence', role: 'pilot', pin: '2468' });
      const mech = await seedUser(repo, { email: 'evid-mech@example.com', displayName: 'Mech Evidence', role: 'mechanic', pin: '3579' });

      const server = createServer({ config, registry, repo, authService, guestService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const adminC = createAuthClient(base);
        await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);
        const pilotC = createAuthClient(base);
        assert.equal((await pilotC.login(pilot.email, 'long-test-passphrase')).status, 200);
        const mechC = createAuthClient(base);
        assert.equal((await mechC.login(mech.email, 'long-test-passphrase')).status, 200);

        // 1. Custom Builder form with Author: anonymous in uploaded template
        const blankPdf = await makeBlankPdfWithAnonymousAuthor();
        const up = await adminC.req('POST', '/api/admin/forms?id=llc-oa&title=Operating%20Agreement', {
          body: blankPdf,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(up.status, 201);
        const staged = await up.json();
        const oaDef = structuredClone(staged.def);
        oaDef.fields.push(
          { name: 'member_name', label: 'Member Name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 680, 220, 20], required: true },
          { name: 'member_sig', label: 'Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [60, 120, 200, 50] },
        );
        assert.equal((await adminC.put('/api/admin/forms/llc-oa', { def: oaDef })).status, 200);
        assert.equal((await adminC.post('/api/admin/vault/forms/llc-oa/publish', { mode: 'new' })).status, 200);

        // Preview (/render) does NOT retain "anonymous" as Author
        const prevRes = await adminC.post('/api/forms/llc-oa/render', { values: { member_name: 'Justin' } });
        assert.equal(prevRes.status, 200);
        const prevDoc = await PDFDocument.load(await prevRes.arrayBuffer());
        assert.equal(prevDoc.getPageCount(), 1);
        assert.notEqual(prevDoc.getAuthor(), 'anonymous');

        // Signed submission appends Certificate page & sets Author to signer name
        const subOaRes = await pilotC.post('/api/forms/llc-oa/submit', {
          values: { member_name: 'Justin Hagemeier', member_sig: fakeSignaturePng() },
          intentConfirmed: true,
          pin: '2468',
        });
        assert.equal(subOaRes.status, 200);
        const subOaJson = await subOaRes.json();
        const oaPdf = Buffer.from(subOaJson.pdfBase64, 'base64');
        const oaDoc = await PDFDocument.load(oaPdf);
        assert.equal(oaDoc.getPageCount(), 2, 'custom signed PDF includes certificate page');
        assert.equal(oaDoc.getAuthor(), 'Pilot Evidence');
        const oaCertText = await pageContent(oaPdf, 1);
        assert.ok(oaCertText.includes(hexText('Electronic Signature Certificate')));
        assert.ok(oaCertText.includes(hexText('Pilot Evidence <evid-pilot@example.com>')));
        assert.ok(oaCertText.includes(hexText(`#${subOaJson.submissionId}`)));
        assert.ok(oaCertText.includes(hexText(subOaJson.signatureSha256)));
        assert.ok(oaCertText.includes(hexText('Authenticated session + Signing PIN')));
        const verifyJson = await (await pilotC.get(`/api/records/${subOaJson.submissionId}/verify`)).json();
        assert.equal(verifyJson.ok, true);
        assert.equal(verifyJson.pdfIntegrityOk, true);

        // 2. Serialized Tech Log Form 1 includes serial number on certificate page
        const tlRes = await pilotC.post('/api/forms/tech-log-form1/submit', {
          values: form1Values(),
          intentConfirmed: true,
          pin: '2468',
        });
        assert.equal(tlRes.status, 200);
        const tlJson = await tlRes.json();
        const tlPdf = Buffer.from(tlJson.pdfBase64, 'base64');
        const tlDoc = await PDFDocument.load(tlPdf);
        assert.equal(tlDoc.getPageCount(), 2);
        const tlCertText = await pageContent(tlPdf, 1);
        assert.ok(tlCertText.includes(hexText(tlJson.serial)));
        assert.ok(tlCertText.includes(hexText(tlJson.signatureSha256)));

        // 3. Multi-stage MX-101 carries both stage signers + emails on its final certificate page and passes verifySubmissionStageChain
        const mxCreate = await pilotC.post('/api/forms/mx-discrepancy-mel/instances', {
          values: mxReportValues({ tail: 'N701EV' }),
          sign: true,
          intentConfirmed: true,
          pin: '2468',
        });
        assert.equal(mxCreate.status, 200);
        const mx1 = await mxCreate.json();
        assert.equal(mx1.stageVerification.ok, true);

        const mxSkip = await mechC.post(`/api/forms/mx-discrepancy-mel/instances/${mx1.submissionId}/stages/defer/skip`, {
          values: { notDeferred: true },
          pin: '3579',
        });
        assert.equal(mxSkip.status, 200);
        const mx2 = await mxSkip.json();
        assert.equal(mx2.stageVerification.ok, true);
        const mxPdf = Buffer.from(mx2.pdfBase64, 'base64');
        const mxDoc = await PDFDocument.load(mxPdf);
        assert.equal(mxDoc.getPageCount(), 3, '2-page MX-101 + 1 certificate page');
        assert.equal(mxDoc.getAuthor(), 'Pilot Evidence');
        const mxCert = await pageContent(mxPdf, 2);
        assert.ok(mxCert.includes(hexText('Pilot Evidence <evid-pilot@example.com>')));
        assert.ok(mxCert.includes(hexText('Mech Evidence <evid-mech@example.com>')));

        // 4. Guest-signed submission carries certificate page with One-time guest signing link method
        assert.equal((await adminC.put('/api/admin/forms/llc-oa/guest-signing', { enabled: true })).status, 200);
        const gInvRes = await adminC.post('/api/guest-invites', {
          formId: 'llc-oa',
          recipientName: 'External Partner',
          recipientEmail: 'partner@example.com',
        });
        assert.equal(gInvRes.status, 201);
        const { token: gToken } = await gInvRes.json();
        const gSubRes = await createAuthClient(base).post(`/api/guest/${gToken}/submit`, {
          signerName: 'External Partner',
          intentConfirmed: true,
          values: { member_name: 'External Partner', member_sig: fakeSignaturePng() },
        });
        assert.equal(gSubRes.status, 200);
        const gSub = await gSubRes.json();
        const gPdf = Buffer.from(gSub.pdfBase64, 'base64');
        const gDoc = await PDFDocument.load(gPdf);
        assert.equal(gDoc.getPageCount(), 2);
        assert.equal(gDoc.getAuthor(), 'External Partner');
        const gCert = await pageContent(gPdf, 1);
        assert.ok(gCert.includes(hexText('External Partner <partner@example.com>')));
        assert.ok(gCert.includes(hexText('One-time guest signing link')));
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });

    it('ships all forms off by default on new workspaces, hides Logbook until aviation forms active, shows Batch by default, and preserves existing active forms (#58, #84)', async () => {
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-p0-defaults-'));
      cpSync(REAL_FORMS_DIR, tmpFormsDir, { recursive: true });
      const store = backend.create();
      const repo = await store.open();
      const nowMs = Date.UTC(2026, 11, 15, 20, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: 'true', FORMS_DIR: tmpFormsDir });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo });
      const authService = createAuthService({ repo, config, clock });

      const admin = await seedMfaAdmin(repo, { email: 'def-admin@example.com', displayName: 'Fresh Admin', pin: '1234' });
      const pilot = await seedUser(repo, { email: 'def-pilot@example.com', displayName: 'Fresh Pilot', role: 'pilot', pin: '2468' });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const adminC = createAuthClient(base);
        await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);
        const pilotC = createAuthClient(base);
        assert.equal((await pilotC.login(pilot.email, 'long-test-passphrase')).status, 200);

        // Fresh workspace: zero active forms, Vault shows 4 inactive bundled forms, Logbook hidden, Batch visible by default (#84)
        const forms0 = await (await pilotC.get('/api/forms')).json();
        assert.deepEqual(forms0.forms, []);
        const me0 = await (await pilotC.get('/api/auth/me')).json();
        assert.deepEqual(me0.features, { logbook: false, batch: true });

        const vault0 = await (await adminC.get('/api/admin/vault')).json();
        assert.equal(vault0.counts.active, 0);
        assert.equal(vault0.counts.inactive, 4);

        // Activate a non-aviation custom form? No Logbook turns on!
        const blankPdf = await makeBlankPdfWithAnonymousAuthor();
        const up = await adminC.req('POST', '/api/admin/forms?id=generic-intake&title=Client%20Intake', {
          body: blankPdf,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(up.status, 201);
        const def = (await up.json()).def;
        def.fields.push({ name: 'full_name', label: 'Full Name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 680, 200, 20] });
        assert.equal((await adminC.put('/api/admin/forms/generic-intake', { def })).status, 200);
        assert.equal((await adminC.post('/api/admin/vault/forms/generic-intake/publish', { mode: 'new' })).status, 200);
        const meCustom = await (await pilotC.get('/api/auth/me')).json();
        assert.deepEqual(meCustom.features, { logbook: false, batch: true });

        // Activating tech-log-form1 turns Logbook on; re-syncing bundled forms preserves existing active state
        assert.equal((await adminC.post('/api/admin/vault/forms/tech-log-form1/activate', {})).status, 200);
        const meAv = await (await pilotC.get('/api/auth/me')).json();
        assert.deepEqual(meAv.features, { logbook: true, batch: true });

        await syncBundledFormsToRepo({ registry, repo, defaultActive: false });
        assert.equal(registry.isActive('tech-log-form1'), true);
        assert.equal(registry.isActive('generic-intake'), true);
        assert.equal(registry.isActive('cdc-attachment-a'), false);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });

    it('hides Batch on /api/auth/me when BATCH_SIGNING_ENABLED=false (#84)', async () => {
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-p0-batchoff-'));
      cpSync(REAL_FORMS_DIR, tmpFormsDir, { recursive: true });
      const store = backend.create();
      const repo = await store.open();
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: 'true', FORMS_DIR: tmpFormsDir, BATCH_SIGNING_ENABLED: 'false' });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo });
      const authService = createAuthService({ repo, config });
      const pilot = await seedUser(repo, { email: 'batch-off@example.com', displayName: 'Batch Off Pilot' });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const pilotC = createAuthClient(base);
        assert.equal((await pilotC.login(pilot.email, 'long-test-passphrase')).status, 200);
        const me = await (await pilotC.get('/api/auth/me')).json();
        assert.deepEqual(me.features, { logbook: false, batch: false });
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });
  });
}
