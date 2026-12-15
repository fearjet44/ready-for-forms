import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
import { createAuthClient, hexText, loginAdminWithMfa, pageContent, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const REAL_FORMS_DIR = new URL('../forms/', import.meta.url).pathname;

async function makeBlankPdf({ width = 612, height = 792 } = {}) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([width, height]);
  return Buffer.from(await doc.save());
}

function mxReportValues(overrides = {}) {
  return {
    operatorName: 'Testflight Aviation LLC',
    operatorCertificate: 'OpSpec D095 / 135-TEST-01',
    tail: 'N123AB',
    makeModel: 'CL-600-2B16 (604)',
    aircraftSerial: '5501',
    station: 'KAPA',
    discoveredDate: '2026-12-03',
    discoveredTime: '07:40',
    phasePreflight: true,
    ataChapter: '34-41',
    discrepancy: 'Weather radar WX FAIL on both MFDs during preflight self-test.',
    reporterName: 'A. Testpilot',
    reporterCertificate: 'ATP 3999001',
    picNotified: true,
    reporterSignature: fakeSignaturePng(),
    ...overrides,
  };
}

function releaseValues(overrides = {}) {
  return {
    tail: 'N123AB',
    flight_date: '2026-11-03',
    regulation: '135',
    trip_number: 'ABJ-402',
    origin: 'KTEB',
    destination: 'KPBI',
    pic: 'A. Testpilot',
    sic: 'B. Samplecopilot',
    dispatcher: 'C. Dispatch',
    discrepancies_reviewed: true,
    mel_reviewed: true,
    weather_notams_reviewed: true,
    weight_balance_verified: true,
    open_mel_items: 'NONE',
    fuel_on_board: '9,400',
    fuel_required: '7,200',
    fuel_added: '350 gal',
    anti_ice_fluid: 'N/A',
    remarks: 'Test release.',
    accept_signature: fakeSignaturePng(),
    accept_date: '2026-11-03',
    ...overrides,
  };
}

for (const backend of batchBackends()) {
  describe(`Generalized per-form serial controls & domain-agnostic lines (${backend.name})`, () => {
    let store;
    let repo;
    let registry;
    let tmpFormsDir;
    let outDir;
    let server;
    let base;
    let adminC;
    let pilotC;
    let ipCounter = 1;
    const nextIp = () => ({ headers: { 'X-Forwarded-For': `10.88.0.${ipCounter++}` } });

    before(async () => {
      tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-sc-forms-'));
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-sc-out-'));
      cpSync(REAL_FORMS_DIR, tmpFormsDir, { recursive: true });

      store = backend.create();
      repo = await store.open();
      const config = loadConfig({ DRY_RUN: '1', OUT_DIR: outDir, MFA_KEY: TEST_MFA_KEY, FORMS_DIR: tmpFormsDir });
      registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: true });
      const authService = createAuthService({ repo, config });
      server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      base = `http://127.0.0.1:${server.address().port}`;

      const adminUser = await seedMfaAdmin(repo, { email: 'sc-admin@example.com', pin: '1234' });
      await seedUser(repo, { email: 'sc-pilot@example.com', displayName: 'SC Pilot', role: 'pilot', pin: '1234' });

      adminC = createAuthClient(base);
      await loginAdminWithMfa(adminC, adminUser.email, 'admin-long-passphrase', adminUser.mfaSecret);
      pilotC = createAuthClient(base);
      await pilotC.login('sc-pilot@example.com', 'long-test-passphrase');
    });

    after(async () => {
      await new Promise((r) => server.close(r));
      await repo.close();
      await store.dispose();
      rmSync(tmpFormsDir, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    });

    it('supports domain-agnostic explicit serial lines (healthcare physicians), archiving, voiding, and zero aviation tail leakage', async () => {
      const blankPdf = await makeBlankPdf();
      const up = await adminC.req('POST', '/api/admin/forms?id=patient-consent&title=Patient%20Consent', {
        body: blankPdf,
        headers: { 'Content-Type': 'application/pdf' },
      });
      assert.equal(up.status, 201);
      const staged = await up.json();
      const def = structuredClone(staged.def);
      def.category = 'Healthcare';
      def.signing = { field: 'sig', requirePin: true, intent: 'I consent to treatment.' };
      def.fields.push(
        { name: 'patient_name', label: 'Patient Name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 660, 220, 20], required: true },
        { name: 'sig', label: 'Patient Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [60, 120, 200, 50] },
      );
      def.serial = { stamp: { page: 0, rect: [430, 740, 140, 22] } };
      assert.equal((await adminC.put('/api/admin/forms/patient-consent', { def })).status, 200);
      assert.equal((await adminC.post('/api/admin/vault/forms/patient-consent/activate', {})).status, 200);

      // Configure explicit picker serial lines labeled "Physician"
      const cfgRes = await adminC.put('/api/admin/forms/patient-consent/serial-config', {
        mode: 'lines',
        lines: {
          lineSource: 'picker',
          scopeLabel: 'Physician',
          allowAdHocLines: false,
          prefixTemplate: '',
          padding: 4,
          startNumber: 1,
        },
      });
      assert.equal(cfgRes.status, 200);
      assert.equal((await cfgRes.json()).serialConfig.lines.scopeLabel, 'Physician');

      // Add Dr. Smith (SM-0100) and Dr. Jones (JN-0001)
      const addSmith = await adminC.put('/api/admin/forms/patient-consent/serial-lines', {
        lineKey: 'DR-SMITH',
        label: 'Dr. Alice Smith',
        prefix: 'SM-',
        padding: 4,
        startNumber: 100,
      });
      assert.equal(addSmith.status, 200);
      assert.equal((await addSmith.json()).line.nextFormatted, 'SM-0100');

      const addJones = await adminC.put('/api/admin/forms/patient-consent/serial-lines', {
        lineKey: 'DR-JONES',
        label: 'Dr. Bob Jones',
        prefix: 'JN-',
        padding: 4,
        startNumber: 1,
      });
      assert.equal(addJones.status, 200);

      // GET /api/forms/patient-consent exposes picker metadata and active lines
      const formMeta = await (await pilotC.get('/api/forms/patient-consent')).json();
      assert.equal(formMeta.serial.mode, 'lines');
      assert.equal(formMeta.serial.lineSource, 'picker');
      assert.equal(formMeta.serial.scopeLabel, 'Physician');
      assert.deepEqual(formMeta.serial.activeLines.map((l) => l.lineKey), ['DR-JONES', 'DR-SMITH']);

      // Submitting without serialLine or with unconfigured line fails with 400
      const missingLine = await pilotC.post('/api/forms/patient-consent/submit', {
        values: { patient_name: 'Jane Testpatient', sig: fakeSignaturePng() },
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(missingLine.status, 400);
      assert.match((await missingLine.json()).error, /Physician is required/i);

      const unknownLine = await pilotC.post('/api/forms/patient-consent/submit', {
        values: { patient_name: 'Jane Testpatient', sig: fakeSignaturePng() },
        serialLine: 'DR-NOBODY',
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(unknownLine.status, 400);

      // Submit for Dr. Smith -> SM-0100 stamped on PDF
      const subSmith1 = await pilotC.post('/api/forms/patient-consent/submit', {
        values: { patient_name: 'Jane Testpatient', sig: fakeSignaturePng() },
        serialLine: 'DR-SMITH',
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(subSmith1.status, 200);
      const sBody1 = await subSmith1.json();
      assert.equal(sBody1.serial, 'SM-0100');
      const pdfText1 = await pageContent(Buffer.from(sBody1.pdfBase64, 'base64'), 0);
      assert.ok(pdfText1.includes(hexText('SM-0100')));

      // Submit for Dr. Jones -> JN-0001
      const subJones1 = await pilotC.post('/api/forms/patient-consent/submit', {
        values: { patient_name: 'Jane Testpatient', sig: fakeSignaturePng() },
        serialLine: 'DR-JONES',
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(subJones1.status, 200);
      assert.equal((await subJones1.json()).serial, 'JN-0001');

      // Archive Dr. Jones -> removed from activeLines and blocked from future submits
      const archRes = await adminC.patch('/api/admin/forms/patient-consent/serial-lines/DR-JONES', { active: false });
      assert.equal(archRes.status, 200);
      assert.deepEqual((await (await pilotC.get('/api/forms/patient-consent')).json()).serial.activeLines.map((l) => l.lineKey), ['DR-SMITH']);

      const blockedArch = await pilotC.post('/api/forms/patient-consent/submit', {
        values: { patient_name: 'Jane Testpatient', sig: fakeSignaturePng() },
        serialLine: 'DR-JONES',
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(blockedArch.status, 400);
      assert.match((await blockedArch.json()).error, /archived/i);

      // Per-form ledger lists patient-consent serials and supports permanent voiding
      const formLedger = await (await adminC.get('/api/admin/forms/patient-consent/serials')).json();
      assert.equal(formLedger.serials.length, 2);

      const voidSmith = await adminC.post('/api/admin/serials/void', {
        scope: 'patient-consent:DR-SMITH',
        number: 100,
        reason: 'Wrong patient chart',
      });
      assert.equal(voidSmith.status, 200);

      // Next Dr. Smith issue gets SM-0101 (never reuses 0100)
      const subSmith2 = await pilotC.post('/api/forms/patient-consent/submit', {
        values: { patient_name: 'Jane Testpatient', sig: fakeSignaturePng() },
        serialLine: 'DR-SMITH',
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(subSmith2.status, 200);
      assert.equal((await subSmith2.json()).serial, 'SM-0101');

      // Non-aviation serial lines NEVER leak into aviation tail pick lists or /logbook/
      const pickLists = await (await pilotC.get('/api/pick-lists')).json();
      assert.equal(pickLists.tails.includes('DR-SMITH'), false);
      assert.equal(pickLists.tails.includes('DR-JONES'), false);
      const logbookTails = await (await pilotC.get('/api/tech-log/tails')).json();
      assert.equal(logbookTails.tails.some((t) => t.tail === 'DR-SMITH' || t.tail === 'DR-JONES'), false);
    });

    it('isolates per-form single counters, supports field-driven {value:3} lines, and preserves linked-form lockstep inheritance', async () => {
      // Configure mx-discrepancy-mel to Single sequential counter ("MX-")
      assert.equal(
        (
          await adminC.put('/api/admin/forms/mx-discrepancy-mel/serial-config', {
            mode: 'single',
            single: { prefix: 'MX-', padding: 5, startNumber: 1 },
          })
        ).status,
        200,
      );

      // Seed a legacy bare tail scope BEFORE adopting/configuring tech-log-form1 to verify upgrade continuity
      await repo.configureSerialScope({ scope: 'N602AB', prefix: '2AB ', padding: 6, startNumber: 40 });
      await repo.allocateSerial({ scope: 'N602AB' }); // 40 issued, next = 41

      // Configure N602AB on tech-log-form1 via per-form serial-lines (adopts legacy N602AB with nextNumber=41)
      const adoptRes = await adminC.put('/api/admin/forms/tech-log-form1/serial-lines', {
        lineKey: 'N602AB',
        label: 'Challenger N602AB',
        prefix: '2AB ',
        padding: 6,
        startNumber: 10,
      });
      assert.equal(adoptRes.status, 200);
      const adoptBody = await adoptRes.json();
      assert.equal(adoptBody.line.scope, 'N602AB');
      assert.equal(adoptBody.line.nextNumber, 41);
      assert.equal(adoptBody.counterKept, true);

      // MX-101 single mode issues MX-00001 completely independent of Tech Log
      const mxRes = await pilotC.post('/api/forms/mx-discrepancy-mel/instances', {
        values: mxReportValues({ tail: 'N602AB' }),
        sign: true,
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(mxRes.status, 200);
      assert.equal((await mxRes.json()).serial, 'MX-00001');

      // Linked child aircraft-release inherits tech-log-form1's adopted N602AB line (2AB 000041)
      const relRes = await pilotC.post('/api/forms/aircraft-release/submit', {
        values: releaseValues({ tail: 'N602AB' }),
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(relRes.status, 200);
      const relBody = await relRes.json();
      assert.equal(relBody.serial, '2AB 000041');

      // Switching tech-log-form1 to Single sequential counter ("TL-") also governs linked aircraft-release
      const tlSingleRes = await adminC.put('/api/admin/forms/tech-log-form1/serial-config', {
        mode: 'single',
        single: { prefix: 'TL-', padding: 4, startNumber: 50 },
      });
      assert.equal(tlSingleRes.status, 200);

      const tlPage = await pilotC.post('/api/forms/tech-log-form1/submit', {
        values: { ...form1Values(), tail: 'N602AB' },
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(tlPage.status, 200);
      const tlBody = await tlPage.json();
      assert.equal(tlBody.serial, 'TL-0050');

      const relLinked = await pilotC.post('/api/forms/aircraft-release/submit', {
        parentSubmissionId: tlBody.submissionId,
        values: releaseValues({ tail: 'N602AB' }),
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(relLinked.status, 200);
      assert.equal((await relLinked.json()).serial, 'TL-0050');

      // Field-driven custom form with {value:3} prefix template and allowAdHocLines toggle
      const blankPdf = await makeBlankPdf();
      await adminC.req('POST', '/api/admin/forms?id=equip-check&title=Equipment%20Check', {
        body: blankPdf,
        headers: { 'Content-Type': 'application/pdf' },
      });
      const eqStaged = await (await adminC.get('/api/admin/forms/equip-check')).json();
      const eqDef = structuredClone(eqStaged.def);
      eqDef.signing = { field: 'sig', requirePin: true, intent: 'Verified.' };
      eqDef.fields.push(
        { name: 'department', label: 'Department', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 680, 180, 20], required: true },
        { name: 'sig', label: 'Inspector', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [60, 120, 180, 50] },
      );
      eqDef.serial = { stamp: { page: 0, rect: [430, 740, 140, 22] } };
      await adminC.put('/api/admin/forms/equip-check', { def: eqDef });
      await adminC.post('/api/admin/vault/forms/equip-check/activate', {});

      await adminC.put('/api/admin/forms/equip-check/serial-config', {
        mode: 'lines',
        lines: {
          lineSource: 'field',
          scopeField: 'department',
          scopeLabel: 'Department',
          allowAdHocLines: true,
          prefixTemplate: '{value:3}-',
          padding: 4,
          startNumber: 1,
        },
      });

      const eqSub1 = await pilotC.post('/api/forms/equip-check/submit', {
        values: { department: 'AVIONICS', sig: fakeSignaturePng() },
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(eqSub1.status, 200);
      assert.equal((await eqSub1.json()).serial, 'ICS-0001');

      // Restricting allowAdHocLines: false rejects unconfigured departments
      await adminC.put('/api/admin/forms/equip-check/serial-config', {
        mode: 'lines',
        lines: {
          lineSource: 'field',
          scopeField: 'department',
          scopeLabel: 'Department',
          allowAdHocLines: false,
          prefixTemplate: '{value:3}-',
          padding: 4,
          startNumber: 1,
        },
      });
      const eqBlocked = await pilotC.post('/api/forms/equip-check/submit', {
        values: { department: 'RAMP', sig: fakeSignaturePng() },
        pin: '1234',
        intentConfirmed: true,
      }, nextIp());
      assert.equal(eqBlocked.status, 400);
      assert.match((await eqBlocked.json()).error, /not configured/i);

      // Audit chain intact
      assert.equal((await (await adminC.get('/api/audit/verify')).json()).ok, true);
    });
  });
}
