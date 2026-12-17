import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig, loadPdfSigningConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import { verifyRecordIntegrity } from '../src/records/query.js';
import { parseDer } from '../src/pdf/asn1.js';
import { appendSignatureCertificate } from '../src/pdf/evidence.js';
import { certifyPdf, inspectPdfCertification } from '../src/pdf/pades.js';
import { createPdfSigner } from '../src/pdf/sign-provider.js';
import { sha256 } from '../src/storage/repository.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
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
const GEN_SCRIPT_PATH = new URL('../scripts/gen-signing-cert.mjs', import.meta.url).pathname;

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
    reporterName: 'PAdES Pilot',
    reporterCertificate: 'ATP 3999001',
    picNotified: true,
    reporterSignature: fakeSignaturePng(),
    ...overrides,
  };
}

function hasBin(bin) {
  return spawnSync('which', [bin], { stdio: 'ignore' }).status === 0;
}

const HAS_QPDF = hasBin('qpdf');
const HAS_PDFSIG = hasBin('pdfsig');
const HAS_OPENSSL = hasBin('openssl');

function runBin(bin, args) {
  return spawnSync(bin, args, { encoding: 'utf8' });
}

function createEphemeralPki(dir, { crlUrl = null } = {}) {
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
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-new',
      '-key',
      caKey,
      '-sha256',
      '-days',
      '365',
      '-config',
      caExt,
      '-out',
      caCert,
    ],
    { stdio: 'pipe' },
  );

  const mintLeaf = ({ name, alg = 'rsa', cn, eku = 'emailProtection,1.2.840.113583.1.1.5', extraExt = '' }) => {
    const keyPath = path.join(dir, `${name}.key.pem`);
    const csrPath = path.join(dir, `${name}.csr.pem`);
    const certPath = path.join(dir, `${name}.cert.pem`);
    const extPath = path.join(dir, `${name}.ext`);

    if (alg === 'ecdsa') {
      execFileSync('openssl', ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-out', keyPath], { stdio: 'pipe' });
    } else {
      execFileSync('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', keyPath], { stdio: 'pipe' });
    }
    execFileSync('openssl', ['req', '-new', '-key', keyPath, '-subj', `/O=Ready 4 Forms Test/CN=${cn}`, '-out', csrPath], { stdio: 'pipe' });

    const extLines = [
      '[v3_leaf]',
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,nonRepudiation',
      `extendedKeyUsage=${eku}`,
      'subjectKeyIdentifier=hash',
      'authorityKeyIdentifier=keyid,issuer',
      ...(crlUrl ? [`crlDistributionPoints=URI:${crlUrl}`] : []),
      ...(extraExt ? [extraExt] : []),
    ];
    writeFileSync(extPath, extLines.join('\n'));
    execFileSync(
      'openssl',
      [
        'x509',
        '-req',
        '-in',
        csrPath,
        '-CA',
        caCert,
        '-CAkey',
        caKey,
        '-CAcreateserial',
        '-out',
        certPath,
        '-days',
        '365',
        '-sha256',
        '-extfile',
        extPath,
        '-extensions',
        'v3_leaf',
      ],
      { stdio: 'pipe' },
    );

    const certPem = readFileSync(certPath, 'utf8');
    const caPem = readFileSync(caCert, 'utf8');
    const chainPem = `${certPem.trim()}\n${caPem.trim()}\n`;
    const chainPath = path.join(dir, `${name}.chain.pem`);
    writeFileSync(chainPath, chainPem);
    return {
      keyPath,
      certPath,
      chainPath,
      keyPem: readFileSync(keyPath, 'utf8'),
      certPem,
      caPem,
      chainPem,
    };
  };

  // Real DER CRL via openssl ca -gencrl
  const crlIndex = path.join(dir, 'index.txt');
  const crlNumber = path.join(dir, 'crlnumber');
  const caCnf = path.join(dir, 'ca.cnf');
  const crlPemPath = path.join(dir, 'ca.crl.pem');
  const crlDerPath = path.join(dir, 'ca.crl.der');
  writeFileSync(crlIndex, '');
  writeFileSync(crlNumber, '01\n');
  writeFileSync(
    caCnf,
    [
      '[ca]',
      'default_ca = CA_default',
      '[CA_default]',
      `database = ${crlIndex}`,
      `crlnumber = ${crlNumber}`,
      `certificate = ${caCert}`,
      `private_key = ${caKey}`,
      'default_md = sha256',
      'default_crl_days = 30',
    ].join('\n'),
  );
  execFileSync('openssl', ['ca', '-config', caCnf, '-gencrl', '-out', crlPemPath], { stdio: 'pipe' });
  execFileSync('openssl', ['crl', '-in', crlPemPath, '-outform', 'DER', '-out', crlDerPath], { stdio: 'pipe' });
  const crlDer = readFileSync(crlDerPath);

  return { caKey, caCert, mintLeaf, crlDer };
}

async function makeSamplePdf(title = 'Issue 73 Test Document') {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage([612, 792]);
  page.drawText(title, { x: 72, y: 700, size: 18 });
  return Buffer.from(await doc.save());
}

function extractCmsAndSignedBytes(pdfBuf) {
  const latin1 = pdfBuf.toString('latin1');
  const br = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(latin1);
  assert.ok(br, 'PDF has /ByteRange');
  const [, a, b, c, d] = br.map(Number);
  const rawHex = Buffer.from(pdfBuf.subarray(b + 1, c - 1).toString('latin1'), 'hex');
  const cmsDer = Buffer.from(parseDer(rawHex, 0).raw);
  const signedBytes = Buffer.concat([pdfBuf.subarray(a, a + b), pdfBuf.subarray(c, c + d)]);
  return { cmsDer, signedBytes };
}

describe('PAdES certifying signatures & cryptographic unit verification (#73)', () => {
  let tmpDir;
  let pki;
  let rsaLeaf;
  let rsaRotatedLeaf;
  let ecLeaf;
  let samplePdf;

  before(async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'r4f-issue73-pki-'));
    pki = createEphemeralPki(tmpDir);
    rsaLeaf = pki.mintLeaf({ name: 'rsa1', alg: 'rsa', cn: 'R4F Unit Signer RSA' });
    rsaRotatedLeaf = pki.mintLeaf({ name: 'rsa2', alg: 'rsa', cn: 'R4F Unit Signer Rotated' });
    ecLeaf = pki.mintLeaf({ name: 'ec1', alg: 'ecdsa', cn: 'R4F Unit Signer ECDSA' });
    samplePdf = await makeSamplePdf();
  });

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('certifies PDFs with RSA-2048 and ECDSA P-256 and passes inspectPdfCertification, qpdf, pdfsig, and openssl cms', async () => {
    for (const [label, leaf, expectedAlg] of [
      ['RSA-2048', rsaLeaf, 'rsa-sha256'],
      ['ECDSA-P256', ecLeaf, 'ecdsa-sha256'],
    ]) {
      const signer = createPdfSigner(
        loadPdfSigningConfig({
          PDF_SIGNING_CERT_PEM: leaf.chainPem.replace(/\r?\n/g, '\\n'),
          PDF_SIGNING_KEY_PEM: leaf.keyPem.replace(/\r?\n/g, '\\n'),
          PDF_SIGNING_LTV: 'false',
        }),
      );
      assert.equal(signer.isEnabled(), true, label);
      assert.equal(signer.getSignatureAlgorithm(), expectedAlg, label);

      const certified = await certifyPdf(samplePdf, { signer, signingDate: new Date('2026-12-16T18:00:00Z') });
      const report = inspectPdfCertification(certified);
      assert.equal(report.certified, true, label);
      assert.equal(report.status, 'valid', label);
      assert.equal(report.valid, true, label);
      assert.equal(report.digestMatch, true, label);
      assert.equal(report.signatureValid, true, label);
      assert.equal(report.signingCertV2Valid, true, label);
      assert.equal(report.coversWholeDocument, true, label);
      assert.equal(report.hasLtvDss, false, label);
      assert.equal(report.docMdpPermission, 1, label);
      assert.equal(report.subFilter, 'ETSI.CAdES.detached', label);
      assert.equal(report.fieldName, 'ES_CERTIFYING_SIGNATURE', label);

      const loaded = await PDFDocument.load(certified, { updateMetadata: false });
      assert.equal(loaded.getPageCount(), 1, label);

      const pdfPath = path.join(tmpDir, `${label}.pdf`);
      writeFileSync(pdfPath, certified);

      if (HAS_QPDF) {
        const q = runBin('qpdf', ['--check', pdfPath]);
        assert.equal(q.status, 0, `${label} qpdf --check failed: ${q.stderr}\n${q.stdout}`);
      }
      if (HAS_PDFSIG) {
        const ps = runBin('pdfsig', ['-nocert', pdfPath]);
        assert.match(ps.stdout, /Signature Validation:\s*Signature is Valid\./, `${label} pdfsig stdout: ${ps.stdout}`);
        assert.match(ps.stdout, /Total document signed/, `${label} pdfsig total document signed: ${ps.stdout}`);
      }
      if (HAS_OPENSSL) {
        const { cmsDer, signedBytes } = extractCmsAndSignedBytes(certified);
        const cmsPath = path.join(tmpDir, `${label}.cms.der`);
        const contentPath = path.join(tmpDir, `${label}.content.bin`);
        writeFileSync(cmsPath, cmsDer);
        writeFileSync(contentPath, signedBytes);
        const ossl = runBin('openssl', [
          'cms',
          '-verify',
          '-binary',
          '-inform',
          'DER',
          '-in',
          cmsPath,
          '-content',
          contentPath,
          '-CAfile',
          pki.caCert,
          '-purpose',
          'any',
          '-out',
          '/dev/null',
        ]);
        assert.equal(ossl.status, 0, `${label} openssl cms -verify failed: ${ossl.stderr}`);
      }
    }
  });

  it('detects PDF body tampering, CMS byte tampering, and unauthorized trailing incremental bytes', async () => {
    const signer = createPdfSigner(
      loadPdfSigningConfig({
        PDF_SIGNING_CERT_PEM: rsaLeaf.chainPem,
        PDF_SIGNING_KEY_PEM: rsaLeaf.keyPem,
        PDF_SIGNING_LTV: 'false',
      }),
    );
    const certified = await certifyPdf(samplePdf, { signer });

    // 1. Flip 1 byte in PDF body (inside uncompressed /Reason string covered by ByteRange)
    const bodyTampered = Buffer.from(certified);
    const titleIdx = bodyTampered.indexOf('Certified by Ready 4 Forms');
    assert.ok(titleIdx > 0);
    bodyTampered[titleIdx] = bodyTampered[titleIdx] ^ 0x01;
    const bodyReport = inspectPdfCertification(bodyTampered);
    assert.equal(bodyReport.certified, true);
    assert.equal(bodyReport.valid, false);
    assert.equal(bodyReport.digestMatch, false);
    if (HAS_PDFSIG) {
      const p = path.join(tmpDir, 'tampered-body.pdf');
      writeFileSync(p, bodyTampered);
      const ps = runBin('pdfsig', ['-nocert', p]);
      assert.doesNotMatch(ps.stdout, /Signature Validation:\s*Signature is Valid\./);
    }

    // 2. Flip 1 byte inside CMS SignatureValue (near end of extracted CMS DER)
    const { cmsDer } = extractCmsAndSignedBytes(certified);
    const cmsTampered = Buffer.from(certified);
    const brMatch = /\/ByteRange\s*\[\s*\d+\s+(\d+)\s+/.exec(cmsTampered.toString('latin1'));
    const contentsStart = Number(brMatch[1]) + 1;
    const sigBytePos = contentsStart + cmsDer.length * 2 - 20;
    cmsTampered[sigBytePos] = cmsTampered[sigBytePos] === 0x41 ? 0x42 : 0x41;
    const cmsReport = inspectPdfCertification(cmsTampered);
    assert.equal(cmsReport.certified, true);
    assert.equal(cmsReport.valid, false);
    assert.equal(cmsReport.signatureValid, false);

    // 3. Append unauthorized trailing bytes after %%EOF
    const trailTampered = Buffer.concat([certified, Buffer.from('\n% unauthorized edit after signing\n', 'latin1')]);
    const trailReport = inspectPdfCertification(trailTampered);
    assert.equal(trailReport.certified, true);
    assert.equal(trailReport.coversWholeDocument, false);
    assert.equal(trailReport.valid, false);
    if (HAS_PDFSIG) {
      const p = path.join(tmpDir, 'tampered-trail.pdf');
      writeFileSync(p, trailTampered);
      const ps = runBin('pdfsig', ['-nocert', p]);
      assert.doesNotMatch(ps.stdout, /Total document signed/);
    }
  });

  it('supports RFC 3161 TSA timestamping (PAdES-B-T) and LTV /DSS incremental updates (PAdES-B-LT)', async () => {
    // 1. TSA Leaf + local HTTP server using `openssl ts -reply`
    const tsaLeaf = pki.mintLeaf({
      name: 'tsa1',
      alg: 'rsa',
      cn: 'R4F Test TSA',
      eku: 'critical,timeStamping',
    });
    const tsaSerial = path.join(tmpDir, 'tsa-serial');
    const tsaCnf = path.join(tmpDir, 'tsa.cnf');
    writeFileSync(tsaSerial, '01\n');
    writeFileSync(
      tsaCnf,
      [
        '[tsa]',
        'default_tsa = tsa_config1',
        '[tsa_config1]',
        `serial = ${tsaSerial}`,
        `signer_cert = ${tsaLeaf.certPath}`,
        `certs = ${pki.caCert}`,
        `signer_key = ${tsaLeaf.keyPath}`,
        'signer_digest = sha256',
        'default_policy = 1.2.3.4.1',
        'digests = sha256, sha384, sha512',
      ].join('\n'),
    );

    const tsaServer = http.createServer(async (req, res) => {
      if (req.url === '/crl') {
        res.writeHead(200, { 'Content-Type': 'application/pkix-crl' });
        return res.end(pki.crlDer);
      }
      if (req.url !== '/tsa' || req.method !== 'POST') {
        res.writeHead(404);
        return res.end();
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const reqPath = path.join(tmpDir, `tsq-${Date.now()}-${Math.random().toString(16).slice(2)}.tsq`);
      const repPath = `${reqPath}.tsr`;
      writeFileSync(reqPath, Buffer.concat(chunks));
      execFileSync('openssl', ['ts', '-reply', '-config', tsaCnf, '-queryfile', reqPath, '-out', repPath], { stdio: 'pipe' });
      const rep = readFileSync(repPath);
      res.writeHead(200, { 'Content-Type': 'application/timestamp-reply' });
      res.end(rep);
    });
    await new Promise((r) => tsaServer.listen(0, '127.0.0.1', r));
    const port = tsaServer.address().port;

    try {
      // Cert with CRL Distribution Point pointing to local HTTP /crl + TSA URL
      const pkiWithCrl = createEphemeralPki(path.join(tmpDir, 'crl-sub'), {
        crlUrl: `http://127.0.0.1:${port}/crl`,
      });
      const crlLeaf = pkiWithCrl.mintLeaf({ name: 'crlleaf', alg: 'rsa', cn: 'R4F LTV Signer' });
      const ltvServer = http.createServer((req, res) => {
        if (req.url === '/crl') {
          res.writeHead(200, { 'Content-Type': 'application/pkix-crl' });
          return res.end(pkiWithCrl.crlDer);
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((r) => ltvServer.listen(0, '127.0.0.1', r));
      const ltvPort = ltvServer.address().port;
      try {
        const crlLeafLive = pkiWithCrl.mintLeaf({
          name: 'crllive',
          alg: 'rsa',
          cn: 'R4F LTV Live Signer',
          extraExt: `crlDistributionPoints=URI:http://127.0.0.1:${ltvPort}/crl`,
        });
        const signer = createPdfSigner(
          loadPdfSigningConfig({
            PDF_SIGNING_CERT_PEM: crlLeafLive.chainPem,
            PDF_SIGNING_KEY_PEM: crlLeafLive.keyPem,
            PDF_SIGNING_TSA_URL: `http://127.0.0.1:${port}/tsa`,
            PDF_SIGNING_LTV: 'true',
          }),
        );
        const ltvCertified = await certifyPdf(samplePdf, { signer });
        const report = inspectPdfCertification(ltvCertified);
        assert.equal(report.certified, true);
        assert.equal(report.valid, true);
        assert.equal(report.hasTimestamp, true);
        assert.equal(report.hasLtvDss, true);
        assert.equal(report.coversWholeDocument, true);
        assert.ok(ltvCertified.toString('latin1').includes('/Type /DSS'));

        const ltvPath = path.join(tmpDir, 'ltv-certified.pdf');
        writeFileSync(ltvPath, ltvCertified);
        if (HAS_QPDF) {
          const q = runBin('qpdf', ['--check', ltvPath]);
          assert.equal(q.status, 0, `LTV qpdf --check failed: ${q.stderr}\n${q.stdout}`);
        }
        if (HAS_PDFSIG) {
          const ps = runBin('pdfsig', ['-nocert', ltvPath]);
          assert.match(ps.stdout, /Signature Validation:\s*Signature is Valid\./, `LTV pdfsig: ${ps.stdout}`);
        }

        // Also test explicit `crlLeaf` unused suppress by passing `ltvData` directly
        const bBtSigner = createPdfSigner(
          loadPdfSigningConfig({
            PDF_SIGNING_CERT_PEM: crlLeaf.chainPem,
            PDF_SIGNING_KEY_PEM: crlLeaf.keyPem,
            PDF_SIGNING_LTV: 'false',
          }),
        );
        const manualLtv = await certifyPdf(samplePdf, { signer: bBtSigner, ltvData: { certs: [], ocsps: [], crls: [pkiWithCrl.crlDer] } });
        assert.equal(inspectPdfCertification(manualLtv).hasLtvDss, true);
        assert.equal(inspectPdfCertification(manualLtv).valid, true);
      } finally {
        await new Promise((r) => ltvServer.close(r));
      }
    } finally {
      await new Promise((r) => tsaServer.close(r));
    }
  });

  it('supports key rotation, rejects mismatched keys, enforces PDF_SIGNING_REQUIRED, and validates scripts/gen-signing-cert.mjs', async () => {
    const s1 = createPdfSigner(loadPdfSigningConfig({ PDF_SIGNING_CERT_PEM: rsaLeaf.chainPem, PDF_SIGNING_KEY_PEM: rsaLeaf.keyPem, PDF_SIGNING_LTV: 'false' }));
    const s2 = createPdfSigner(loadPdfSigningConfig({ PDF_SIGNING_CERT_PEM: rsaRotatedLeaf.chainPem, PDF_SIGNING_KEY_PEM: rsaRotatedLeaf.keyPem, PDF_SIGNING_LTV: 'false' }));
    const pdf1 = await certifyPdf(samplePdf, { signer: s1 });
    const pdf2 = await certifyPdf(samplePdf, { signer: s2 });
    assert.equal(inspectPdfCertification(pdf1).valid, true);
    assert.equal(inspectPdfCertification(pdf2).valid, true);
    assert.notEqual(inspectPdfCertification(pdf1).certSerialNumber, inspectPdfCertification(pdf2).certSerialNumber);

    const mismatched = createPdfSigner(loadPdfSigningConfig({ PDF_SIGNING_CERT_PEM: rsaLeaf.chainPem, PDF_SIGNING_KEY_PEM: rsaRotatedLeaf.keyPem }));
    assert.equal(mismatched.invalid, true);
    assert.equal(mismatched.invalidReason, 'key_cert_mismatch');
    assert.equal(mismatched.isEnabled(), false);

    const requiredDisabled = createPdfSigner(loadPdfSigningConfig({ PDF_SIGNING_REQUIRED: 'true' }));
    await assert.rejects(certifyPdf(samplePdf, { signer: requiredDisabled }), (err) => err.status === 503 && err.code === 'pdf_signing_unavailable');

    const genDir = path.join(tmpDir, 'gen-script-out');
    execFileSync('node', [GEN_SCRIPT_PATH, '--out-dir', genDir, '--cn', 'Scripted Cert'], { stdio: 'pipe' });
    const genSigner = createPdfSigner(
      loadPdfSigningConfig({
        PDF_SIGNING_CERT_PATH: path.join(genDir, 'signing.chain.pem'),
        PDF_SIGNING_KEY_PATH: path.join(genDir, 'signing.key.pem'),
        PDF_SIGNING_LTV: 'false',
      }),
    );
    assert.equal(genSigner.isEnabled(), true);
    assert.equal(genSigner.getMetadata().signerName, 'Scripted Cert');
    const genCertified = await certifyPdf(samplePdf, { signer: genSigner });
    assert.equal(inspectPdfCertification(genCertified).valid, true);

    // verifyRecordIntegrity returns ok: false when stored PDF has invalid PAdES signature even if hash matches
    const tamperedStored = Buffer.from(genCertified);
    const bodyOffset = tamperedStored.indexOf('Certified by Ready 4 Forms');
    assert.ok(bodyOffset > 0);
    tamperedStored[bodyOffset] = tamperedStored[bodyOffset] ^ 0x04;
    const stubRepo = {
      getSubmission: async () => ({
        id: 77,
        formId: 'stub',
        status: 'submitted',
        serial: null,
        tail: null,
        hasPdf: true,
        pdfSha256: sha256(tamperedStored),
      }),
      listSubmissionSignatures: async () => [],
      getSubmissionPdf: async () => tamperedStored,
    };
    const brokenReport = await verifyRecordIntegrity({ repo: stubRepo, recordId: 77 });
    assert.equal(brokenReport.ok, false);
    assert.equal(brokenReport.pdfIntegrityOk, true);
    assert.equal(brokenReport.pdfCertification.certified, true);
    assert.equal(brokenReport.pdfCertification.valid, false);
  });
});

for (const backend of batchBackends()) {
  describe(`Issue #73 PAdES E2E across pipelines & /records verification (${backend.name})`, () => {
    it('certifies single-stage, multi-stage, guest, and batch PDFs, hides doc hash from cert page, and verifies via /records', async () => {
      const pkiDir = mkdtempSync(path.join(tmpdir(), 'r4f-e2e-pki-'));
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-e2e-forms-'));
      cpSync(REAL_FORMS_DIR, tmpFormsDir, { recursive: true });
      const pki = createEphemeralPki(pkiDir);
      const leaf = pki.mintLeaf({ name: 'e2e', alg: 'rsa', cn: 'Ready 4 Forms E2E Authority' });

      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 16, 19, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: '1',
        PUBLIC_URL: 'https://r4f-test.example',
        FORMS_DIR: tmpFormsDir,
        PDF_SIGNING_CERT_PEM: leaf.chainPem.replace(/\r?\n/g, '\\n'),
        PDF_SIGNING_KEY_PEM: leaf.keyPem.replace(/\r?\n/g, '\\n'),
        PDF_SIGNING_REASON: 'Certified by Test E2E',
        PDF_SIGNING_LTV: 'false',
      });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: true });
      const authService = createAuthService({ repo, config, clock });

      const admin = await seedMfaAdmin(repo, { email: 'pades-admin@example.com', displayName: 'PAdES Admin', pin: '1234' });
      const pilot = await seedUser(repo, { email: 'pades-pilot@example.com', displayName: 'PAdES Pilot', role: 'pilot', pin: '2468' });
      const mech = await seedUser(repo, { email: 'pades-mech@example.com', displayName: 'PAdES Mech', role: 'mechanic', pin: '3579' });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        const adminC = createAuthClient(base);
        await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);
        const pilotC = createAuthClient(base);
        assert.equal((await pilotC.login(pilot.email, 'long-test-passphrase')).status, 200);
        const mechC = createAuthClient(base);
        assert.equal((await mechC.login(mech.email, 'long-test-passphrase')).status, 200);

        // 1. Single-stage serialized form (tech-log-form1)
        const f1Res = await pilotC.post('/api/forms/tech-log-form1/submit', {
          values: form1Values(),
          intentConfirmed: true,
          pin: '2468',
        });
        assert.equal(f1Res.status, 200);
        const f1Out = await f1Res.json();
        const f1Pdf = Buffer.from(f1Out.pdfBase64, 'base64');
        assert.equal(sha256(f1Pdf), f1Out.pdfSha256);
        const f1Cert = inspectPdfCertification(f1Pdf);
        assert.equal(f1Cert.certified, true);
        assert.equal(f1Cert.valid, true);
        assert.equal(f1Cert.docMdpPermission, 1);

        // Certificate page must NOT contain document hash, and MUST link to /records/?record=<id>
        const f1Doc = await PDFDocument.load(f1Pdf);
        const f1CertPage = await pageContent(f1Pdf, f1Doc.getPageCount() - 1);
        assert.ok(!f1CertPage.includes(hexText('Signed Form SHA-256')));
        assert.ok(!f1CertPage.includes(hexText(f1Out.pdfSha256)));
        assert.ok(f1CertPage.includes(hexText(`/records/?record=${f1Out.submissionId}`).slice(1, -1)));

        // GET /api/records/:id/verify includes pdfCertification
        const recVerify = await (await pilotC.get(`/api/records/${f1Out.submissionId}/verify`)).json();
        assert.equal(recVerify.ok, true);
        assert.equal(recVerify.pdfCertification.certified, true);
        assert.equal(recVerify.pdfCertification.valid, true);

        // POST /api/records/verify-file without recordId (auto-detect) and with ?recordId
        const vfAuto = await pilotC.req('POST', '/api/records/verify-file', {
          body: f1Pdf,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(vfAuto.status, 200);
        const vfAutoJson = await vfAuto.json();
        assert.equal(vfAutoJson.matched, true);
        assert.equal(vfAutoJson.matchKind, 'submission');
        assert.equal(vfAutoJson.record.id, f1Out.submissionId);
        assert.equal(vfAutoJson.pdfCertification.valid, true);
        assert.ok(vfAutoJson.audit.some((a) => a.action.startsWith('submission.')));

        const vfById = await pilotC.req('POST', `/api/records/verify-file?recordId=${f1Out.submissionId}`, {
          body: f1Pdf,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(vfById.status, 200);
        assert.equal((await vfById.json()).matched, true);

        // Tampered uploaded PDF fails match + fails PAdES check
        const tampered = Buffer.from(f1Pdf);
        const idx = tampered.indexOf('Ready 4 Forms');
        tampered[idx] = tampered[idx] ^ 0x02;
        const vfTampered = await pilotC.req('POST', `/api/records/verify-file?recordId=${f1Out.submissionId}`, {
          body: tampered,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(vfTampered.status, 200);
        const vfTamperedJson = await vfTampered.json();
        assert.equal(vfTamperedJson.matched, false);
        assert.equal(vfTamperedJson.pdfCertification.certified, true);
        assert.equal(vfTamperedJson.pdfCertification.valid, false);

        // Non-PDF rejected 400
        const vfBad = await pilotC.req('POST', '/api/records/verify-file', {
          body: Buffer.from('not a pdf'),
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(vfBad.status, 400);

        // 2. Multi-stage form (mx-discrepancy-mel)
        const mxCreate = await pilotC.post('/api/forms/mx-discrepancy-mel/instances', {
          values: mxReportValues({ tail: 'N701EV' }),
          sign: true,
          intentConfirmed: true,
          pin: '2468',
        });
        assert.equal(mxCreate.status, 200);
        const mx1 = await mxCreate.json();
        assert.equal(inspectPdfCertification(Buffer.from(mx1.pdfBase64, 'base64')).valid, true);

        const mxSkip = await mechC.post(`/api/forms/mx-discrepancy-mel/instances/${mx1.submissionId}/stages/defer/skip`, {
          values: { notDeferred: true },
          pin: '3579',
        });
        assert.equal(mxSkip.status, 200);
        const mx2 = await mxSkip.json();
        assert.equal(mx2.stageVerification.ok, true);
        assert.equal(inspectPdfCertification(Buffer.from(mx2.pdfBase64, 'base64')).valid, true);

        // 3. Guest-signed submission (custom form with guest signing enabled)
        const tplPdf = await makeSamplePdf('Guest Signing Form');
        const upRes = await adminC.req('POST', '/api/admin/forms?id=pades-guest&title=PAdES%20Guest', {
          body: tplPdf,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(upRes.status, 201);
        const stagedDef = structuredClone((await upRes.json()).def);
        stagedDef.fields.push(
          { name: 'signer_text', label: 'Signer Text', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 620, 220, 20], required: true },
          { name: 'guest_sig', label: 'Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [60, 120, 200, 50] },
        );
        assert.equal((await adminC.put('/api/admin/forms/pades-guest', { def: stagedDef })).status, 200);
        assert.equal((await adminC.post('/api/admin/vault/forms/pades-guest/publish', { mode: 'new' })).status, 200);
        assert.equal((await adminC.put('/api/admin/forms/pades-guest/guest-signing', { enabled: true })).status, 200);
        const invRes = await adminC.post('/api/guest-invites', {
          formId: 'pades-guest',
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
        const gSubJson = await gSubRes.json();
        const gCert = inspectPdfCertification(Buffer.from(gSubJson.pdfBase64, 'base64'));
        assert.equal(gCert.certified, true);
        assert.equal(gCert.valid, true);

        // 4. Batch signing pipeline
        const batchCreate = await pilotC.post('/api/batch/batches', { name: 'PAdES Batch', serialEnabled: false });
        assert.equal(batchCreate.status, 201);
        const batchId = (await batchCreate.json()).batch.id;
        const batchDocPdf = await makeSamplePdf('Batch Target PDF');
        const upDoc = await pilotC.req('POST', `/api/batch/batches/${batchId}/documents?name=batch-doc.pdf`, {
          body: batchDocPdf,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(upDoc.status, 201);
        const docId = (await upDoc.json()).document.id;
        assert.equal(
          (
            await pilotC.put(`/api/batch/batches/${batchId}/signature`, {
              signerName: 'PAdES Pilot',
              signature: fakeSignaturePng(),
            })
          ).status,
          200,
        );
        assert.equal(
          (
            await pilotC.put(`/api/batch/batches/${batchId}/placement`, {
              placement: { page: 0, anchor: 'start', x: 0.1, y: 0.75, w: 0.3, h: 0.08 },
            })
          ).status,
          200,
        );
        const signBatchRes = await pilotC.post(`/api/batch/batches/${batchId}/documents/${docId}/sign`, {
          pin: '2468',
          intentConfirmed: true,
        });
        assert.equal(signBatchRes.status, 200);
        const dlBatch = await pilotC.get(`/api/batch/batches/${batchId}/documents/${docId}/signed.pdf`);
        assert.equal(dlBatch.status, 200);
        const signedBatchBytes = Buffer.from(await dlBatch.arrayBuffer());
        assert.equal(inspectPdfCertification(signedBatchBytes).valid, true);

        const vfBatch = await pilotC.req('POST', '/api/records/verify-file', {
          body: signedBatchBytes,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(vfBatch.status, 200);
        const vfBatchJson = await vfBatch.json();
        assert.equal(vfBatchJson.matched, true);
        assert.equal(vfBatchJson.matchKind, 'batch_document');
        assert.equal(vfBatchJson.batchDocument.id, docId);
        assert.equal(vfBatchJson.pdfCertification.valid, true);

        // 5. Legacy / uncertified PDF backward compatibility (when signing is disabled)
        const legacyBytes = await appendSignatureCertificate(await makeSamplePdf('Legacy'), {
          formTitle: 'Legacy Form',
          formId: 'pades-guest',
          recordId: 99999,
          certified: false,
          entries: [{ signerName: 'Legacy User', signedAt: '2026-12-01T00:00:00Z', signatureSha256: 'a'.repeat(64) }],
        });
        const legacyRow = await repo.createSubmission({
          formId: 'pades-guest',
          formVersion: 1,
          templateSha256: 'b'.repeat(64),
          userId: pilot.id,
          tail: 'LEGACY',
          status: 'submitted',
          data: {},
          pdfSha256: sha256(legacyBytes),
          signedPdf: legacyBytes,
          signerName: 'Legacy User',
          signedAt: '2026-12-01T00:00:00Z',
        });
        const legacyVerify = await (await pilotC.get(`/api/records/${legacyRow.id}/verify`)).json();
        assert.equal(legacyVerify.ok, true);
        assert.equal(legacyVerify.pdfCertification.certified, false);
        assert.equal(legacyVerify.pdfCertification.status, 'uncertified');
        const vfLegacy = await (
          await pilotC.req('POST', '/api/records/verify-file', {
            body: legacyBytes,
            headers: { 'Content-Type': 'application/pdf' },
          })
        ).json();
        assert.equal(vfLegacy.matched, true);
        assert.equal(vfLegacy.pdfCertification.status, 'uncertified');
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
        rmSync(pkiDir, { recursive: true, force: true });
      }
    });
  });
}

describe('Records UI verification controls & security contracts (#73)', () => {
  it('renders verify PDF controls, ?record= deep-link, and passes CSP hygiene checks', async () => {
    const html = await readFile(new URL('../public/records/index.html', import.meta.url), 'utf8');
    const js = await readFile(new URL('../public/records/records.js', import.meta.url), 'utf8');

    assert.match(html, /id="verifyCard"/);
    assert.match(html, /id="verifyFileForm"/);
    assert.match(html, /id="verifyFile"/);
    assert.match(html, /id="verifyRecordId"/);
    assert.match(html, /id="verifyFileBtn"/);
    assert.match(html, /id="verifyResult"/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'no inline <script> in records/index.html');

    assert.match(js, /\/api\/records\/verify-file/);
    assert.match(js, /params\.get\('record'\)/);
    assert.doesNotMatch(js, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);
    assert.ok(!/^await\s/m.test(js), 'no top-level await in records.js');
  });
});
