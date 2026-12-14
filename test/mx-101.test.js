import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { ruleConfigErrors } from '../src/forms/rules.js';
import { stageConfigErrors } from '../src/forms/stages.js';
import { fillPdf } from '../src/pdf/fill.js';
import { stampSerial } from '../src/pdf/stamp.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng } from './fixtures/values.js';
import {
  createAuthClient,
  hexText,
  imageCount,
  loginAdminWithMfa,
  pageContent,
  seedMfaAdmin,
  seedUser,
  silentLogger,
  TEST_MFA_KEY,
} from './helpers.js';

const FORMS_DIR = new URL('../forms/', import.meta.url).pathname;
const EXPECTED_SHA256 = '0c358934fff62f62912fac4a441e12aff9e4d20280f068b61e87836efdc5ac98';

describe('Form MX-101 definition and PDF template contract', () => {
  const registry = loadRegistry(FORMS_DIR);
  const form = registry.get('mx-discrepancy-mel');

  it('pins templateSha256, passes stage and rule boot checks, and verifies every AcroForm field', async () => {
    assert.equal(form.templateSha256, EXPECTED_SHA256);
    assert.equal(form.def.templateSha256, EXPECTED_SHA256);
    assert.equal(form.def.retainPdf, true);
    assert.equal(form.def.hooks, 'mx-discrepancy-mel');
    assert.equal(form.def.stages.length, 5);
    assert.deepEqual(stageConfigErrors(form.def), []);
    assert.deepEqual(ruleConfigErrors(form.def), []);
    await registry.verifyTemplates();
  });

  it('fills every field through fillPdf + stampSerial with zero warnings and flattens cleanly', async () => {
    const SIG = fakeSignaturePng();
    const values = {};
    for (const f of form.def.fields) {
      if (f.widget === 'signature') values[f.name] = SIG;
      else if (f.widget === 'checkbox') values[f.name] = true;
      else if (f.widget === 'date') values[f.name] = '2026-12-08';
      else if (f.widget === 'integer') values[f.name] = '5';
      else if (f.widget === 'multiline') values[f.name] = 'Sample maintenance narrative citing AMM 34-41-11 and 14 CFR 43.9.';
      else values[f.name] = `${f.name}-val`;
    }
    const { bytes, warnings } = await fillPdf(form, values, { now: new Date('2026-12-08T18:00:00Z') });
    assert.deepEqual(warnings, []);
    const stamped = await stampSerial(bytes, form.def.serial.stamp, '3AB 000123');
    const doc = await PDFDocument.load(stamped);
    assert.equal(doc.getPageCount(), 2);
    assert.equal(doc.getForm().getFields().length, 0);
    assert.equal(await imageCount(stamped), 5);
    const p1 = await pageContent(stamped, 0);
    assert.ok(p1.includes(hexText('3AB 000123')));
  });
});

for (const backend of batchBackends()) {
  describe(`Form MX-101 end-to-end deferred & not-deferred workflows (${backend.name})`, () => {
    let store;
    let repo;
    let server;
    let base;
    let outDir;
    let pilot;
    let mech;
    let admin;
    let pilotC;
    let mechC;
    let adminC;
    const SIG = fakeSignaturePng();

    before(async () => {
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-mx101-out-'));
      const registry = loadRegistry(FORMS_DIR);
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      await repo.configureSerialScope({ scope: 'N123AB', prefix: '3AB ', padding: 6, startNumber: 123 });
      const config = { ...loadConfig({ DRY_RUN: '1', MFA_KEY: TEST_MFA_KEY }), outDir };
      pilot = await seedUser(repo, {
        email: 'pilot@example.com',
        displayName: 'A. Testpilot',
        role: 'pilot',
        password: 'pilot-long-passphrase',
        pin: '5678',
      });
      mech = await seedUser(repo, {
        email: 'mech@example.com',
        displayName: 'R. Wrench',
        role: 'mechanic',
        password: 'mech-long-passphrase',
        pin: '2468',
      });
      admin = await seedMfaAdmin(repo, {
        email: 'dom@example.com',
        displayName: 'C. Logbook',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      server = createServer({ config, registry, repo, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;
      pilotC = createAuthClient(base);
      mechC = createAuthClient(base);
      adminC = createAuthClient(base);
      assert.equal((await pilotC.login(pilot.email, 'pilot-long-passphrase')).status, 200);
      assert.equal((await mechC.login(mech.email, 'mech-long-passphrase')).status, 200);
      await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret);
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
      rmSync(outDir, { recursive: true, force: true });
    });

    const MX = '/api/forms/mx-discrepancy-mel';
    const utcNow = new Date();
    const utcYmd = (offsetDays = 0) => {
      const dt = new Date(Date.UTC(utcNow.getUTCFullYear(), utcNow.getUTCMonth(), utcNow.getUTCDate() + offsetDays));
      const pad2 = (n) => String(n).padStart(2, '0');
      return {
        iso: `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`,
        mdy: `${pad2(dt.getUTCMonth() + 1)}/${pad2(dt.getUTCDate())}/${dt.getUTCFullYear()}`,
      };
    };
    const todayDate = utcYmd(0);
    const day1Date = utcYmd(1);
    const day10Date = utcYmd(10);

    const reportValues = () => ({
      operatorName: 'Testflight Aviation LLC',
      operatorCertificate: 'OpSpec D095 / 135-TEST-01',
      tail: 'N123AB',
      makeModel: 'CL-600-2B16 (604)',
      aircraftSerial: '5501',
      station: 'KAPA',
      discoveredDate: todayDate.iso,
      discoveredTime: '07:40',
      phasePreflight: true,
      ataChapter: '34-41',
      discrepancy: 'Weather radar WX FAIL on both MFDs during preflight self-test.',
      reporterName: 'A. Testpilot',
      reporterCertificate: 'ATP 3999001',
      picNotified: true,
      reporterSignature: SIG,
    });

    it('completes the full 5-stage deferred path, enforcing rules, calculated expiry, intermediate delivery, and review separation', async () => {
      const ip = { headers: { 'x-forwarded-for': '10.10.1.1' } };

      // Stage 1 rejects two discovery phases (exactlyOne rule)
      const twoPhases = await pilotC.post(
        `${MX}/instances`,
        { values: { ...reportValues(), phaseFlight: true }, sign: true, intentConfirmed: true, pin: '5678' },
        ip,
      );
      assert.equal(twoPhases.status, 400);
      assert.match((await twoPhases.json()).error, /Choose one discovery phase/);

      const s1 = await pilotC.post(`${MX}/instances`, { values: reportValues(), sign: true, intentConfirmed: true, pin: '5678' }, ip);
      assert.equal(s1.status, 200);
      const b1 = await s1.json();
      assert.equal(b1.serial, '3AB 000123');
      const id = b1.instance.id;

      // Stage 2: RIE forbidden for Cat D, and calculated fields cannot be spoofed by user
      const spoofCalc = await mechC.patch(`${MX}/instances/${id}`, { values: { calendarDay1: '01/01/2099' } });
      assert.equal(spoofCalc.status, 400);
      assert.equal((await spoofCalc.json()).code, 'calculated_field');

      const baseDefer = {
        melItem: '34-41-01',
        melTitle: 'Weather Radar System',
        melInstalledRequired: '1 / 0',
        deferralDate: todayDate.iso,
        placardInstalled: true,
        dilEntered: true,
        deferralMxName: 'R. Wrench',
        deferralMxCertificate: 'A&P 3888002',
        deferralMxDateTime: `${todayDate.iso} 15:25Z`,
        deferralMxSignature: SIG,
      };
      const badRie = await mechC.post(
        `${MX}/instances/${id}/stages/defer/sign`,
        { values: { ...baseDefer, melCatD: true, rieUsed: true }, intentConfirmed: true, pin: '2468' },
        ip,
      );
      assert.equal(badRie.status, 400);
      assert.match((await badRie.json()).error, /not allowed for Category D/);

      const s2 = await mechC.post(
        `${MX}/instances/${id}/stages/defer/sign`,
        { values: { ...baseDefer, melCatC: true, rieNA: true }, intentConfirmed: true, pin: '2468' },
        ip,
      );
      assert.equal(s2.status, 200);
      const b2 = await s2.json();
      assert.equal(b2.instance.data.calendarDay1, day1Date.mdy);
      assert.equal(b2.instance.data.deferralExpires, `${day10Date.mdy} 2359Z`);

      // Stage 3: PIC Acceptance (mechanic cannot sign pic-accept; pilot signs)
      assert.equal(
        (
          await mechC.post(
            `${MX}/instances/${id}/stages/pic-accept/sign`,
            {
              values: { picAckName: 'R. Wrench', picAckCertificate: 'A&P', picAckDateTime: 'now', picAckSignature: SIG },
              intentConfirmed: true,
              pin: '2468',
            },
            ip,
          )
        ).status,
        403,
      );
      const s3 = await pilotC.post(
        `${MX}/instances/${id}/stages/pic-accept/sign`,
        {
          values: {
            picAckName: 'A. Testpilot',
            picAckCertificate: 'ATP 3999001',
            picAckDateTime: `${todayDate.iso} 15:40Z`,
            picAckSignature: SIG,
          },
          intentConfirmed: true,
          pin: '5678',
        },
        ip,
      );
      assert.equal(s3.status, 200);

      // Stage 4: RTS requires melCleared + dilUpdated when deferred, and delivers intermediate PDF
      const rtsValues = {
        correctiveAction: 'Replaced weather radar R/T unit per AMM 34-41-11; ops check normal per AMM 34-41-00 Task 501.',
        partOffPn: '622-5132-101',
        partOffSn: 'RT-18442',
        partOnPn: '622-5132-101',
        partOnSnRelease: 'RT-20915 / 8130-3 #88412',
        correctedDate: todayDate.iso,
        rtsName: 'R. Wrench',
        rtsCertificate: 'A&P 3888002',
        rtsDate: todayDate.iso,
        rtsSignature: SIG,
      };
      const missingClear = await mechC.post(
        `${MX}/instances/${id}/stages/rts/sign`,
        { values: rtsValues, intentConfirmed: true, pin: '2468' },
        ip,
      );
      assert.equal(missingClear.status, 400);
      assert.match((await missingClear.json()).error, /MEL Item Cleared and DIL Updated/);

      const s4 = await mechC.post(
        `${MX}/instances/${id}/stages/rts/sign`,
        { values: { ...rtsValues, melCleared: true, dilUpdated: true }, intentConfirmed: true, pin: '2468', to: 'mx@example.com' },
        ip,
      );
      assert.equal(s4.status, 200);
      const b4 = await s4.json();
      assert.equal(b4.delivered, true);
      assert.equal(b4.final, false);
      assert.equal(b4.subject, 'MX Discrepancy N123AB 3AB 000123 - 34-41');
      assert.equal(b4.filename, 'mx-discrepancy-N123AB-3AB-000123.pdf');

      // Stage 5: Review forbids same signer (R. Wrench) and can be restricted to ['admin'] via /api/admin/org-settings/stage-roles
      assert.equal(
        (
          await mechC.post(
            `${MX}/instances/${id}/stages/review/sign`,
            {
              values: { reviewName: 'R. Wrench', reviewCertificate: 'A&P 3888002', reviewDate: todayDate.iso, reviewSignature: SIG },
              intentConfirmed: true,
              pin: '2468',
            },
            ip,
          )
        ).status,
        403,
      );

      const overrideRes = await adminC.put('/api/admin/org-settings/stage-roles', {
        formId: 'mx-discrepancy-mel',
        stageId: 'review',
        roles: ['admin'],
      });
      assert.equal(overrideRes.status, 200);

      const s5 = await adminC.post(
        `${MX}/instances/${id}/stages/review/sign`,
        {
          values: {
            reviewName: 'C. Logbook',
            reviewCertificate: 'A&P / IA 3777003',
            reviewDate: todayDate.iso,
            reviewSignature: SIG,
          },
          intentConfirmed: true,
          pin: '1234',
          to: 'records@example.com',
        },
        ip,
      );
      assert.equal(s5.status, 200);
      const b5 = await s5.json();
      assert.equal(b5.final, true);
      assert.equal(b5.stages.length, 5);
      assert.equal(b5.stageVerification.ok, true);
    });

    it('completes the not-deferred path (report -> skip defer -> auto-skip pic-accept -> rts -> review) and passes /api/audit/verify', async () => {
      const ip = { headers: { 'x-forwarded-for': '10.10.2.2' } };

      // Also exercise admin MEL calendar basis endpoint
      const maintRes = await adminC.patch('/api/admin/org-settings/maintenance', {
        melCalendarBasis: 'local',
        melTimeZone: 'America/Denver',
      });
      assert.equal(maintRes.status, 200);
      assert.equal((await maintRes.json()).maintenance.melCalendarBasis, 'local');

      const s1 = await pilotC.post(`${MX}/instances`, { values: reportValues(), sign: true, intentConfirmed: true, pin: '5678' }, ip);
      assert.equal(s1.status, 200);
      const b1 = await s1.json();
      assert.equal(b1.serial, '3AB 000124');
      const id = b1.instance.id;

      // Skip stage 2 (defer) with notDeferred=true -> auto-skips stage 3 (pic-accept)
      const skipped = await mechC.post(
        `${MX}/instances/${id}/stages/defer/skip`,
        { values: { notDeferred: true }, pin: '2468' },
        ip,
      );
      assert.equal(skipped.status, 200);
      const sb = await skipped.json();
      assert.equal(sb.stage.kind, 'skipped');
      assert.deepEqual(sb.autoSkipped.map((a) => a.stageId), ['pic-accept']);
      assert.equal(sb.instance.currentStageId, 'rts');
      assert.equal(sb.stageVerification.ok, true);

      // Stage 4 (rts) does NOT require melCleared/dilUpdated when notDeferred=true
      const s4 = await mechC.post(
        `${MX}/instances/${id}/stages/rts/sign`,
        {
          values: {
            correctiveAction: 'Reseated WX radar connector J14 and verified normal self-test per AMM 34-41-00 Task 501.',
            correctedDate: '2026-12-03',
            rtsName: 'R. Wrench',
            rtsCertificate: 'A&P 3888002',
            rtsDate: '2026-12-03',
            rtsSignature: SIG,
          },
          intentConfirmed: true,
          pin: '2468',
        },
        ip,
      );
      assert.equal(s4.status, 200);

      // Stage 5 (review) by C. Logbook
      const s5 = await adminC.post(
        `${MX}/instances/${id}/stages/review/sign`,
        {
          values: {
            reviewName: 'C. Logbook',
            reviewCertificate: 'A&P / IA 3777003',
            reviewDate: '2026-12-03',
            reviewSignature: SIG,
          },
          intentConfirmed: true,
          pin: '1234',
        },
        ip,
      );
      assert.equal(s5.status, 200);
      const b5 = await s5.json();
      assert.equal(b5.final, true);
      assert.deepEqual(
        b5.stages.map((s) => [s.stageId, s.kind]),
        [
          ['report', 'signed'],
          ['defer', 'skipped'],
          ['pic-accept', 'skipped'],
          ['rts', 'signed'],
          ['review', 'signed'],
        ],
      );
      assert.equal(b5.stageVerification.ok, true);

      const verify = await (await adminC.get('/api/audit/verify')).json();
      assert.equal(verify.ok, true);
      assert.equal(verify.stageChains.ok, true);
    });
  });
}
