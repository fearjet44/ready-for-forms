import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig, loadPdfSigningConfig } from '../src/config.js';
import { updateOrgBrandingSettings } from '../src/forms/org-settings.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import {
  certifyPdf,
  DEFAULT_PDF_SIGNING_REASON,
  inspectPdfCertification,
  resolvePdfSigningReason,
} from '../src/pdf/pades.js';
import { createPdfSigner } from '../src/pdf/sign-provider.js';
import {
  formatBatchCardLinkTitle,
  formatCertificationBadge,
  formatCertificationSummary,
  isLegacyUncertifiedPdf,
} from '../public/logic.js';
import { formatBatchIntroHint, formatBatchStep2Hint } from '../public/batch/logic.js';
import { createRepository } from '../src/storage/index.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const REAL_FORMS_DIR = new URL('../forms/', import.meta.url).pathname;
const pub = (rel) => readFileSync(new URL('../public/' + rel, import.meta.url), 'utf8');

function createEphemeralLeafCert(dir, { cn = 'Platform Document Signer CA' } = {}) {
  mkdirSync(dir, { recursive: true });
  const caKey = path.join(dir, 'ca.key.pem');
  const caCert = path.join(dir, 'ca.cert.pem');
  const caExt = path.join(dir, 'ca.ext');
  execFileSync('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', caKey], { stdio: 'pipe' });
  writeFileSync(
    caExt,
    [
      '[req]',
      'distinguished_name = req_dn',
      'x509_extensions = v3_ca',
      'prompt = no',
      '[req_dn]',
      'O = Ready 4 Forms Test',
      'CN = Test Root CA',
      '[v3_ca]',
      'subjectKeyIdentifier=hash',
      'authorityKeyIdentifier=keyid:always,issuer',
      'basicConstraints=critical,CA:TRUE',
      'keyUsage=critical,keyCertSign,cRLSign',
    ].join('\n'),
  );
  execFileSync('openssl', ['req', '-x509', '-new', '-key', caKey, '-sha256', '-days', '365', '-config', caExt, '-out', caCert], { stdio: 'pipe' });

  const keyPath = path.join(dir, 'leaf.key.pem');
  const csrPath = path.join(dir, 'leaf.csr.pem');
  const certPath = path.join(dir, 'leaf.cert.pem');
  const extPath = path.join(dir, 'leaf.ext');
  execFileSync('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', keyPath], { stdio: 'pipe' });
  execFileSync('openssl', ['req', '-new', '-key', keyPath, '-subj', `/O=Ready 4 Forms Test/CN=${cn}`, '-out', csrPath], { stdio: 'pipe' });
  writeFileSync(
    extPath,
    [
      '[v3_leaf]',
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,nonRepudiation',
      'extendedKeyUsage=emailProtection,1.2.840.113583.1.1.5',
      'subjectKeyIdentifier=hash',
      'authorityKeyIdentifier=keyid,issuer',
    ].join('\n'),
  );
  execFileSync(
    'openssl',
    ['x509', '-req', '-in', csrPath, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', certPath, '-days', '365', '-sha256', '-extfile', extPath, '-extensions', 'v3_leaf'],
    { stdio: 'pipe' },
  );

  const certPem = readFileSync(certPath, 'utf8');
  const caPem = readFileSync(caCert, 'utf8');
  return {
    keyPem: readFileSync(keyPath, 'utf8'),
    chainPem: `${certPem.trim()}\n${caPem.trim()}\n`,
  };
}

async function makeSamplePdf(title = 'Sample PDF') {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText(title, { x: 72, y: 720, size: 14, font });
  return Buffer.from(await doc.save());
}

function mxReportValues(overrides = {}) {
  return {
    operatorName: 'Acme Aviation LLC',
    operatorCertificate: 'OpSpec D095 / 135-TEST-01',
    tail: 'N701EV',
    makeModel: 'CL-600-2B16 (604)',
    aircraftSerial: '5501',
    station: 'KAPA',
    discoveredDate: '2026-12-17',
    discoveredTime: '07:40',
    phasePreflight: true,
    ataChapter: '34-41',
    discrepancy: 'Sample discrepancy for PAdES tenant reason check.',
    reporterName: 'PAdES Pilot',
    reporterCertificate: 'ATP 3999001',
    picNotified: true,
    reporterSignature: fakeSignaturePng(),
    ...overrides,
  };
}

describe('P2 Walkthrough Polish (#90) & Tenant Seal Reason (#91)', () => {
  describe('#90 UI copy & verify badge polish', () => {
    it('keeps home Batch Signing card link distinct from section heading (#90 item 1)', () => {
      assert.equal(formatBatchCardLinkTitle({ batchTitle: 'Batch signing' }), 'Open batch queue');
      assert.equal(formatBatchCardLinkTitle({ batchTitle: 'Field Work Orders' }), 'Open batch queue');
      assert.equal(formatBatchCardLinkTitle({ batchTitle: 'Open batch queue' }), 'Open workspace queue');
      assert.equal(formatBatchCardLinkTitle({ batchTitle: '  open batch queue ' }), 'Open workspace queue');

      const indexJs = pub('index.js');
      assert.match(indexJs, /formatBatchCardLinkTitle\(/);
      assert.doesNotMatch(indexJs, /\$\('batchCardLinkTitle'\)\.textContent\s*=\s*authState\.labels\.batchTitle/);
    });

    it('distinguishes Uncertified (PDF signing not enabled) from Uncertified (Legacy PDF) and displays Reason (#90 item 2, #91)', () => {
      assert.equal(isLegacyUncertifiedPdf({ signedAt: '2026-12-17T12:00:00Z', pdfSigningEnabled: false }), false);
      assert.equal(isLegacyUncertifiedPdf({ signedAt: '2026-12-01T00:00:00Z', pdfSigningEnabled: false }), true);
      assert.equal(isLegacyUncertifiedPdf({ signedAt: '2026-12-17T12:00:00Z', pdfSigningEnabled: true }), true);

      assert.deepEqual(
        formatCertificationBadge({ certified: false, status: 'uncertified', valid: null }, { signedAt: '2026-12-17T12:00:00Z', pdfSigningEnabled: false }),
        { text: 'Uncertified (PDF signing not enabled)', kind: '' },
      );
      assert.equal(
        formatCertificationSummary({ certified: false, status: 'uncertified', valid: null }, { signedAt: '2026-12-17T12:00:00Z', pdfSigningEnabled: false }),
        'Uncertified (PDF signing not enabled)',
      );

      assert.deepEqual(
        formatCertificationBadge({ certified: false, status: 'uncertified', valid: null }, { signedAt: '2026-12-01T00:00:00Z', pdfSigningEnabled: false }),
        { text: 'Uncertified (Legacy PDF)', kind: '' },
      );
      assert.equal(
        formatCertificationSummary({ certified: false, status: 'uncertified', valid: null }, { signedAt: '2026-12-01T00:00:00Z', pdfSigningEnabled: false }),
        'Uncertified (legacy PDF)',
      );

      assert.deepEqual(
        formatCertificationBadge({ certified: false, status: 'uncertified', valid: null }, { signedAt: '2026-12-17T12:00:00Z', pdfSigningEnabled: true }),
        { text: 'Uncertified (Legacy PDF)', kind: '' },
      );

      const summary = formatCertificationSummary({
        certified: true,
        valid: true,
        docMdpPermission: 1,
        signerName: 'Platform Cert',
        reason: 'Certified by Ready 4 Forms for Acme (US)',
      });
      assert.match(summary, /Reason: Certified by Ready 4 Forms for Acme \(US\)/);
      assert.match(summary, /Signer: Platform Cert/);
    });

    it('renders accurate Batch intro & Step 2 hints across serial and PAdES combinations (#90 item 3)', () => {
      const noCertNoSerial = formatBatchStep2Hint({ serialEnabled: false, pdfSigningEnabled: false });
      assert.doesNotMatch(noCertNoSerial.beforeForms, /serial/i);
      assert.doesNotMatch(noCertNoSerial.beforeForms, /digital certificate|PAdES|certifying/i);
      assert.match(noCertNoSerial.beforeForms, /Signature Certificate page/);

      const noCertWithSerial = formatBatchStep2Hint({ serialEnabled: true, pdfSigningEnabled: false });
      assert.match(noCertWithSerial.beforeForms, /sequential serial/);
      assert.doesNotMatch(noCertWithSerial.beforeForms, /digital certificate|PAdES|certifying/i);

      const certNoSerial = formatBatchStep2Hint({ serialEnabled: false, pdfSigningEnabled: true });
      assert.doesNotMatch(certNoSerial.beforeForms, /serial/i);
      assert.match(certNoSerial.beforeForms, /PAdES certifying signature/);
      assert.match(certNoSerial.beforeForms, /Signature Certificate page/);

      const certWithSerial = formatBatchStep2Hint({ serialEnabled: true, pdfSigningEnabled: true });
      assert.match(certWithSerial.beforeForms, /sequential serial/);
      assert.match(certWithSerial.beforeForms, /PAdES certifying signature/);

      const introOff = formatBatchIntroHint({ pdfSigningEnabled: false });
      assert.doesNotMatch(introOff.beforeForms, /digital certificate|PAdES|certifying/i);
      assert.match(introOff.beforeForms, /Signature Certificate page/);

      const introOn = formatBatchIntroHint({ pdfSigningEnabled: true });
      assert.match(introOn.beforeForms, /PAdES certifying signature/);

      const batchHtml = pub('batch/index.html');
      const batchJs = pub('batch/batch.js');
      assert.match(batchHtml, /id="batchIntroHint"/);
      assert.match(batchHtml, /id="step2SigHint"/);
      assert.doesNotMatch(batchHtml, /does not add a PDF digital certificate/);
      assert.doesNotMatch(batchJs, /innerHTML/);
      assert.match(batchJs, /renderHintWithFormsLink\(/);
    });
  });

  describe('#91 Per-tenant PDF certification Reason', () => {
    it('resolves tenant Reason defaults, explicit overrides, and {tenant} placeholder', () => {
      assert.equal(resolvePdfSigningReason({ tenantName: 'Acme Aviation' }), 'Certified by Ready 4 Forms for Acme Aviation');
      assert.equal(resolvePdfSigningReason({ tenantName: null }), DEFAULT_PDF_SIGNING_REASON);
      assert.equal(
        resolvePdfSigningReason({ meta: { reason: 'Custom Reason', reasonExplicit: true }, tenantName: 'Acme Aviation' }),
        'Custom Reason',
      );
      assert.equal(
        resolvePdfSigningReason({ meta: { reason: DEFAULT_PDF_SIGNING_REASON, reasonExplicit: true }, tenantName: 'Acme Aviation' }),
        DEFAULT_PDF_SIGNING_REASON,
      );
      assert.equal(
        resolvePdfSigningReason({ meta: { reason: 'Sealed for {tenant}', reasonExplicit: true }, tenantName: 'Acme Aviation' }),
        'Sealed for Acme Aviation',
      );
      assert.equal(
        resolvePdfSigningReason({ meta: { reason: 'Sealed for {tenant}', reasonExplicit: true }, tenantName: '' }),
        'Sealed',
      );
      assert.equal(
        resolvePdfSigningReason({ reason: 'Direct {tenant}', meta: { reason: 'Env Reason', reasonExplicit: true }, tenantName: 'Acme' }),
        'Direct Acme',
      );

      assert.equal(loadPdfSigningConfig({}).reasonExplicit, false);
      assert.equal(loadPdfSigningConfig({ PDF_SIGNING_REASON: '   ' }).reasonExplicit, false);
      assert.equal(loadPdfSigningConfig({ PDF_SIGNING_REASON: 'Custom Seal' }).reasonExplicit, true);
    });

    it('round-trips certifyPdf + inspectPdfCertification with tenant parentheses while keeping platform cert CN', async () => {
      const pkiDir = mkdtempSync(path.join(tmpdir(), 'r4f-p2-pki-'));
      try {
        const leaf = createEphemeralLeafCert(pkiDir, { cn: 'R4 Suite LLC' });
        const cfg = loadPdfSigningConfig({
          PDF_SIGNING_CERT_PEM: leaf.chainPem.replace(/\r?\n/g, '\\n'),
          PDF_SIGNING_KEY_PEM: leaf.keyPem.replace(/\r?\n/g, '\\n'),
          PDF_SIGNING_LTV: 'false',
        });
        assert.equal(cfg.reasonExplicit, false);
        const signer = createPdfSigner(cfg, { logger: silentLogger });
        assert.equal(signer.isEnabled(), true);

        const pdf = await makeSamplePdf('Parenthesis Tenant Test');
        const certified = await certifyPdf(pdf, { signer, tenantName: 'Acme (US)', signingDate: new Date('2026-12-17T18:00:00Z') });
        const info = inspectPdfCertification(certified);
        assert.equal(info.certified, true);
        assert.equal(info.valid, true);
        assert.equal(info.signerName, 'R4 Suite LLC');
        assert.equal(info.reason, 'Certified by Ready 4 Forms for Acme (US)');
      } finally {
        rmSync(pkiDir, { recursive: true, force: true });
      }
    });

    it('E2E (sqlite): stamps per-tenant Reason across submit, stages, guest, and batch, and exposes pdfSigningEnabled on /records and /batch/session', async () => {
      const pkiDir = mkdtempSync(path.join(tmpdir(), 'r4f-p2-e2e-pki-'));
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-p2-e2e-forms-'));
      cpSync(REAL_FORMS_DIR, tmpFormsDir, { recursive: true });
      const leaf = createEphemeralLeafCert(pkiDir, { cn: 'R4 Suite LLC' });

      const repo = await createRepository({ dbPath: ':memory:' });
      await repo.migrate();
      let nowMs = Date.UTC(2026, 11, 17, 19, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: '1',
        PUBLIC_URL: 'https://r4f-p2-test.example',
        FORMS_DIR: tmpFormsDir,
        PDF_SIGNING_CERT_PEM: leaf.chainPem.replace(/\r?\n/g, '\\n'),
        PDF_SIGNING_KEY_PEM: leaf.keyPem.replace(/\r?\n/g, '\\n'),
        PDF_SIGNING_LTV: 'false',
      });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: true });
      const authService = createAuthService({ repo, config, clock });

      const admin = await seedMfaAdmin(repo, { email: 'p2-admin@example.com', displayName: 'P2 Admin', pin: '1234' });
      const pilot = await seedUser(repo, { email: 'p2-pilot@example.com', displayName: 'P2 Pilot', role: 'pilot', pin: '2468' });
      const mech = await seedUser(repo, { email: 'p2-mech@example.com', displayName: 'P2 Mech', role: 'mechanic', pin: '3579' });

      await updateOrgBrandingSettings(repo, { orgName: 'Acme Aviation', actorUserId: admin.id });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;

      // Secondary server with PDF signing disabled to assert pdfSigningEnabled: false
      const disabledConfig = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: '1', FORMS_DIR: tmpFormsDir });
      const disabledServer = createServer({ config: disabledConfig, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => disabledServer.once('listening', r));
      const disabledBase = `http://127.0.0.1:${disabledServer.address().port}`;

      try {
        const adminC = createAuthClient(base);
        await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);
        const pilotC = createAuthClient(base);
        assert.equal((await pilotC.login(pilot.email, 'long-test-passphrase')).status, 200);
        const mechC = createAuthClient(base);
        assert.equal((await mechC.login(mech.email, 'long-test-passphrase')).status, 200);

        const expectedReason = 'Certified by Ready 4 Forms for Acme Aviation';

        // /api/batch/session reports pdfSigningEnabled: true when enabled and false when disabled
        const batchSess = await (await pilotC.get('/api/batch/session')).json();
        assert.equal(batchSess.pdfSigningEnabled, true);

        const disabledPilotC = createAuthClient(disabledBase);
        assert.equal((await disabledPilotC.login(pilot.email, 'long-test-passphrase')).status, 200);
        const disabledSess = await (await disabledPilotC.get('/api/batch/session')).json();
        assert.equal(disabledSess.pdfSigningEnabled, false);

        // 1. Single-stage submit
        const f1Res = await pilotC.post('/api/forms/tech-log-form1/submit', {
          values: form1Values(),
          intentConfirmed: true,
          pin: '2468',
        });
        assert.equal(f1Res.status, 200);
        const f1Out = await f1Res.json();
        const f1Pdf = Buffer.from(f1Out.pdfBase64, 'base64');
        const f1Cert = inspectPdfCertification(f1Pdf);
        assert.equal(f1Cert.valid, true);
        assert.equal(f1Cert.signerName, 'R4 Suite LLC');
        assert.equal(f1Cert.reason, expectedReason);

        // /api/records/:id/verify & /api/records/verify-file expose pdfSigningEnabled: true / false
        const verEnabled = await (await pilotC.get(`/api/records/${f1Out.submissionId}/verify`)).json();
        assert.equal(verEnabled.pdfSigningEnabled, true);
        assert.equal(verEnabled.pdfCertification.reason, expectedReason);

        const verDisabled = await (await disabledPilotC.get(`/api/records/${f1Out.submissionId}/verify`)).json();
        assert.equal(verDisabled.pdfSigningEnabled, false);

        // 2. Multi-stage instance
        const mxCreate = await pilotC.post('/api/forms/mx-discrepancy-mel/instances', {
          values: mxReportValues({ tail: 'N701EV' }),
          sign: true,
          intentConfirmed: true,
          pin: '2468',
        });
        assert.equal(mxCreate.status, 200);
        const mx1 = await mxCreate.json();
        const mx1Cert = inspectPdfCertification(Buffer.from(mx1.pdfBase64, 'base64'));
        assert.equal(mx1Cert.valid, true);
        assert.equal(mx1Cert.reason, expectedReason);

        const mxSkip = await mechC.post(`/api/forms/mx-discrepancy-mel/instances/${mx1.submissionId}/stages/defer/skip`, {
          values: { notDeferred: true },
          pin: '3579',
        });
        assert.equal(mxSkip.status, 200);
        const mx2Cert = inspectPdfCertification(Buffer.from((await mxSkip.json()).pdfBase64, 'base64'));
        assert.equal(mx2Cert.valid, true);
        assert.equal(mx2Cert.reason, expectedReason);

        // 3. Guest-signed submission
        const tplPdf = await makeSamplePdf('Guest Tenant Reason Form');
        const upRes = await adminC.req('POST', '/api/admin/forms?id=p2-guest&title=P2%20Guest', {
          body: tplPdf,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(upRes.status, 201);
        const stagedDef = structuredClone((await upRes.json()).def);
        stagedDef.fields.push(
          { name: 'signer_text', label: 'Signer Text', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 620, 220, 20], required: true },
          { name: 'guest_sig', label: 'Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [60, 120, 200, 50] },
        );
        assert.equal((await adminC.put('/api/admin/forms/p2-guest', { def: stagedDef })).status, 200);
        assert.equal((await adminC.post('/api/admin/vault/forms/p2-guest/publish', { mode: 'new' })).status, 200);
        assert.equal((await adminC.put('/api/admin/forms/p2-guest/guest-signing', { enabled: true })).status, 200);
        const invRes = await adminC.post('/api/guest-invites', {
          formId: 'p2-guest',
          recipientName: 'Guest Signer',
          recipientEmail: 'guest@example.com',
        });
        assert.equal(invRes.status, 201);
        const { token: gToken } = await invRes.json();
        const gSubRes = await createAuthClient(base).post(`/api/guest/${gToken}/submit`, {
          signerName: 'Guest Signer',
          intentConfirmed: true,
          values: { signer_text: 'Confirmed', guest_sig: fakeSignaturePng() },
        });
        assert.equal(gSubRes.status, 200);
        const gCert = inspectPdfCertification(Buffer.from((await gSubRes.json()).pdfBase64, 'base64'));
        assert.equal(gCert.valid, true);
        assert.equal(gCert.reason, expectedReason);

        // 4. Batch signing pipeline
        const batchCreate = await pilotC.post('/api/batch/batches', { name: 'Tenant Seal Batch', serialEnabled: false });
        assert.equal(batchCreate.status, 201);
        const batchId = (await batchCreate.json()).batch.id;
        const batchDocPdf = await makeSamplePdf('Batch Tenant Seal Doc');
        const upDoc = await pilotC.req('POST', `/api/batch/batches/${batchId}/documents?name=batch-doc.pdf`, {
          body: batchDocPdf,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(upDoc.status, 201);
        const docId = (await upDoc.json()).document.id;
        assert.equal((await pilotC.put(`/api/batch/batches/${batchId}/signature`, { signerName: 'P2 Pilot', signature: fakeSignaturePng() })).status, 200);
        assert.equal((await pilotC.put(`/api/batch/batches/${batchId}/placement`, { placement: { page: 0, anchor: 'start', x: 0.1, y: 0.75, w: 0.3, h: 0.08 } })).status, 200);
        assert.equal((await pilotC.post(`/api/batch/batches/${batchId}/documents/${docId}/sign`, { pin: '2468', intentConfirmed: true })).status, 200);

        const dlBatch = await pilotC.get(`/api/batch/batches/${batchId}/documents/${docId}/signed.pdf`);
        assert.equal(dlBatch.status, 200);
        const signedBatchBytes = Buffer.from(await dlBatch.arrayBuffer());

        const vfBatch = await (
          await pilotC.req('POST', '/api/records/verify-file', {
            body: signedBatchBytes,
            headers: { 'Content-Type': 'application/pdf' },
          })
        ).json();
        assert.equal(vfBatch.matched, true);
        assert.equal(vfBatch.pdfSigningEnabled, true);
        assert.equal(vfBatch.pdfCertification.signerName, 'R4 Suite LLC');
        assert.equal(vfBatch.pdfCertification.reason, expectedReason);

        const vfDisabled = await (
          await disabledPilotC.req('POST', '/api/records/verify-file', {
            body: await makeSamplePdf('Plain Uncertified Upload'),
            headers: { 'Content-Type': 'application/pdf' },
          })
        ).json();
        assert.equal(vfDisabled.pdfSigningEnabled, false);
        assert.equal(vfDisabled.pdfCertification.certified, false);
      } finally {
        server.close();
        disabledServer.close();
        await repo.close();
        rmSync(pkiDir, { recursive: true, force: true });
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });
  });
});
