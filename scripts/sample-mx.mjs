// Dry-run Form MX-101 samples with FAKE fixture data into OUT_DIR (default ./out):
//   1. DRAFT preview after discrepancy report entry (carrying the red SERIAL NO. DRAFT stamp)
//   2. Fully signed 5-stage record (report -> defer -> pic-accept -> rts -> review) carrying an issued serial
// Uses an in-memory SQLite database so no real serial counter moves and nothing is sent.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { createDraft, renderInstancePreview, signStage } from '../src/forms/stages-service.js';
import { createRepository } from '../src/storage/index.js';

function squigglePng({ freq = 25, phase = 0, w = 520, h = 110 } = {}) {
  const px = Buffer.alloc(w * h * 4);
  for (let x = 24; x < w - 24; x++) {
    const y = Math.max(8, Math.min(h - 9, Math.round(h / 2 + 32 * Math.sin(x / freq + phase) * Math.cos(x / 85))));
    for (let dy = -2; dy <= 2; dy++) {
      const idx = ((y + dy) * w + x) * 4;
      px[idx] = 11;
      px[idx + 1] = 26;
      px[idx + 2] = 92;
      px[idx + 3] = 255;
    }
  }
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const crcT = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
  });
  const crc = (b) => {
    let c = -1;
    for (const v of b) c = crcT[(c ^ v) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
  const chunk = (t, d) => {
    const l = Buffer.alloc(4);
    l.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([l, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

const cfg = loadConfig({ DRY_RUN: '1', OUT_DIR: process.env.OUT_DIR });
const registry = loadRegistry(cfg.formsDir);
await registry.verifyTemplates();
const form = registry.get('mx-discrepancy-mel');

const repo = await createRepository({ dbPath: ':memory:' });
await repo.migrate();
await repo.upsertForm({
  id: form.def.id,
  title: form.def.title,
  version: form.def.version,
  templateSha256: form.templateSha256,
});
await repo.configureSerialScope({ scope: 'N123AB', prefix: '3AB ', padding: 6, startNumber: 123 });

const pilot = await repo.createUser({ email: 'pilot@example.test', displayName: 'A. Testpilot', role: 'pilot' });
const mechanic = await repo.createUser({ email: 'mx@example.test', displayName: 'R. Wrench', role: 'mechanic' });
const reviewer = await repo.createUser({ email: 'dom@example.test', displayName: 'C. Logbook', role: 'admin' });

const pilotSig = squigglePng({ freq: 21, phase: 0.3 });
const mxSig = squigglePng({ freq: 28, phase: 1.4 });
const reviewSig = squigglePng({ freq: 18, phase: 2.5 });

const stage1Values = {
  operatorName: 'Testflight Aviation LLC',
  operatorCertificate: 'OpSpec D095 / 135-TEST-01',
  deferralNo: 'MEL-2026-014',
  tail: 'N123AB',
  makeModel: 'CL-600-2B16 (604)',
  aircraftSerial: '5501',
  station: 'KAPA',
  airframeTotalTime: '4523.8',
  totalCycles: '2814',
  melRevision: 'Rev 12 (2026-03-15)',
  mmelBasis: 'CL-604 MMEL Rev 19',
  discoveredDate: '2026-12-03',
  discoveredTime: '07:40',
  phasePreflight: true,
  ataChapter: '34-41',
  discrepancy:
    'Weather radar system shows WX FAIL annunciation on both MFDs during preflight self-test; no radar returns displayed in TEST or WX mode.',
  reporterName: 'A. Testpilot',
  reporterCertificate: 'ATP 3999001',
  picNotified: true,
};

mkdirSync(cfg.outDir, { recursive: true });
const { instance } = await createDraft({ form, body: { values: stage1Values }, repo, actorUserId: pilot.id });
const draftPreview = await renderInstancePreview({
  form,
  instanceId: instance.id,
  body: { values: stage1Values },
  repo,
  now: new Date('2026-12-03T14:45:00Z'),
});
const draftPath = path.join(cfg.outDir, draftPreview.filename);
writeFileSync(draftPath, draftPreview.pdf);
console.log(`draft preview: ${draftPath}`);

// Stage 1: Discrepancy Report (A. Testpilot)
await signStage({
  form,
  instanceId: instance.id,
  stageId: 'report',
  body: { values: { ...stage1Values, reporterSignature: pilotSig }, intentConfirmed: true },
  config: cfg,
  repo,
  registry,
  actorUserId: pilot.id,
  actorRole: pilot.role,
  signerName: pilot.displayName,
  now: new Date('2026-12-03T14:50:00Z'),
});

// Stage 2: MEL Deferral — MEL 34-41-01 Cat C (R. Wrench)
await signStage({
  form,
  instanceId: instance.id,
  stageId: 'defer',
  body: {
    values: {
      melItem: '34-41-01',
      melTitle: 'Weather Radar System',
      melCatC: true,
      melInstalledRequired: '1 / 0',
      deferralDate: '2026-12-03',
      rieNA: true,
      melProvisos:
        'May be inoperative provided operations are not conducted along routes where thunderstorms or potentially hazardous weather conditions detectable by airborne weather radar may be expected.',
      maintenanceProcedure:
        'Opened and collared WX RDR circuit breaker CB-B14 with deferral tag tied to record serial; installed INOP placard on center radar control panel per MEL 34-41-01 (M).',
      operationsProcedure:
        'Verify current and forecast route weather prior to dispatch; avoid areas of known or forecast thunderstorms and convective activity per MEL 34-41-01 (O).',
      placardInstalled: true,
      cbCollared: true,
      dilEntered: true,
      deferralMxName: 'R. Wrench',
      deferralMxCertificate: 'A&P 3888002',
      deferralMxDateTime: '2026-12-03 15:25Z',
      deferralMxSignature: mxSig,
    },
    intentConfirmed: true,
  },
  config: cfg,
  repo,
  registry,
  actorUserId: mechanic.id,
  actorRole: mechanic.role,
  signerName: mechanic.displayName,
  now: new Date('2026-12-03T15:25:00Z'),
});

// Stage 3: PIC Acceptance (A. Testpilot)
await signStage({
  form,
  instanceId: instance.id,
  stageId: 'pic-accept',
  body: {
    values: {
      picAckName: 'A. Testpilot',
      picAckCertificate: 'ATP 3999001',
      picAckDateTime: '2026-12-03 15:40Z',
      picAckSignature: pilotSig,
    },
    intentConfirmed: true,
  },
  config: cfg,
  repo,
  registry,
  actorUserId: pilot.id,
  actorRole: pilot.role,
  signerName: pilot.displayName,
  now: new Date('2026-12-03T15:40:00Z'),
});

// Stage 4: Corrective Action & Return to Service (R. Wrench)
await signStage({
  form,
  instanceId: instance.id,
  stageId: 'rts',
  body: {
    values: {
      correctiveAction:
        'Removed faulty weather radar receiver/transmitter (R/T) unit and installed serviceable replacement R/T unit per AMM 34-41-11. Removed CB collar and INOP placard. Performed operational and self-test check per AMM 34-41-00 Task 501; system tested normal with no faults.',
      partOffPn: '622-5132-101',
      partOffSn: 'RT-18442',
      partOnPn: '622-5132-101',
      partOnSnRelease: 'RT-20915 / 8130-3 #88412',
      correctedDate: '2026-12-08',
      correctedAirframeTime: '4531.2',
      workOrder: 'WO-2026-1208',
      melCleared: true,
      dilUpdated: true,
      rtsName: 'R. Wrench',
      rtsCertificate: 'A&P 3888002',
      rtsDate: '2026-12-08',
      rtsSignature: mxSig,
    },
    intentConfirmed: true,
    to: '',
  },
  config: cfg,
  repo,
  registry,
  actorUserId: mechanic.id,
  actorRole: mechanic.role,
  signerName: mechanic.displayName,
  now: new Date('2026-12-08T17:10:00Z'),
});

// Stage 5: Records Review (C. Logbook)
const finalOut = await signStage({
  form,
  instanceId: instance.id,
  stageId: 'review',
  body: {
    values: {
      reviewName: 'C. Logbook',
      reviewCertificate: 'A&P / IA 3777003',
      reviewDate: '2026-12-08',
      reviewSignature: reviewSig,
    },
    intentConfirmed: true,
    to: '',
  },
  config: cfg,
  repo,
  registry,
  actorUserId: reviewer.id,
  actorRole: reviewer.role,
  signerName: reviewer.displayName,
  now: new Date('2026-12-08T18:00:00Z'),
});
if (finalOut.status !== 200) throw new Error(finalOut.body.error || 'Failed to sign MX-101 review stage');

const signedPath = path.join(cfg.outDir, finalOut.body.filename);
writeFileSync(signedPath, Buffer.from(finalOut.body.pdfBase64, 'base64'));
console.log(`signed: ${signedPath} (serial ${finalOut.body.serial})`);
await repo.close();
