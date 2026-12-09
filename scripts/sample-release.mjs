// Dry-run lockstep Aircraft Release + Tech Log Form 1 sample with FAKE data into OUT_DIR (default ./out).
// Demonstrates creating a linked Release before Tech Log return, previewing DRAFTs, signing Release FIRST
// (allocating the lockstep serial), and signing Tech Log SECOND (inheriting the exact same serial).
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { createDraft, renderInstancePreview, signStage } from '../src/forms/stages-service.js';
import { createRepository } from '../src/storage/index.js';
import { fakeSignaturePng, form1Values } from '../test/fixtures/values.js';

const cfg = loadConfig({ DRY_RUN: '1', OUT_DIR: process.env.OUT_DIR });
const registry = loadRegistry(cfg.formsDir);
const releaseForm = registry.get('aircraft-release');
const form1 = registry.get('tech-log-form1');

const repo = await createRepository({ dbPath: ':memory:' });
await repo.migrate();
for (const f of registry.list()) await repo.upsertForm(f);
await repo.configureSerialScope({ scope: 'N123AB', prefix: '3AB ', padding: 6, startNumber: 123 });

const sig = fakeSignaturePng();
const releaseValues = {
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
  remarks: 'Sample lockstep Release linked to Tech Log Form 1.',
  accept_signature: sig,
  accept_date: '2026-11-03',
};

mkdirSync(cfg.outDir, { recursive: true });

// 1. Create Release draft (auto-creates Tech Log Form 1 parent draft)
const { instance: releaseDraft } = await createDraft({ form: releaseForm, body: { values: releaseValues }, repo, registry });
const draftPreview = await renderInstancePreview({ form: releaseForm, instanceId: releaseDraft.id, body: { values: releaseValues }, repo });
const draftPath = path.join(cfg.outDir, draftPreview.filename);
writeFileSync(draftPath, draftPreview.pdf);
console.log(`release draft preview: ${draftPath} (parent Tech Log #${releaseDraft.parentSubmissionId})`);

// 2. Sign Release FIRST -> allocates 3AB 000123 on parent Tech Log
const releaseSigned = await signStage({
  form: releaseForm,
  instanceId: releaseDraft.id,
  stageId: 'sign',
  body: { values: releaseValues, intentConfirmed: true, to: '' },
  config: cfg,
  repo,
  registry,
  actorRole: 'pilot',
  signerName: 'A. Testpilot',
});
if (releaseSigned.status !== 200) throw new Error(releaseSigned.body.error);
const releaseOut = path.join(cfg.outDir, releaseSigned.body.filename);
writeFileSync(releaseOut, Buffer.from(releaseSigned.body.pdfBase64, 'base64'));
console.log(`release signed: ${releaseOut} (serial ${releaseSigned.body.serial})`);

// 3. Sign Tech Log Returning SECOND -> inherits 3AB 000123 with 0 additional allocations
const logSigned = await signStage({
  form: form1,
  instanceId: releaseDraft.parentSubmissionId,
  stageId: 'sign',
  body: { values: form1Values(), intentConfirmed: true, to: '' },
  config: cfg,
  repo,
  registry,
  actorRole: 'pilot',
  signerName: 'A. Testpilot',
});
if (logSigned.status !== 200) throw new Error(logSigned.body.error);
const logOut = path.join(cfg.outDir, logSigned.body.filename);
writeFileSync(logOut, Buffer.from(logSigned.body.pdfBase64, 'base64'));
console.log(`tech log signed: ${logOut} (serial ${logSigned.body.serial})`);

const serialCount = (await repo.listSerials({ scope: 'N123AB' })).length;
console.log(`serial rows for N123AB: ${serialCount}`);
await repo.close();
