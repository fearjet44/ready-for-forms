// Dry-run Tech Log Form 1 samples with FAKE data into OUT_DIR (default ./out): a preview with the
// DRAFT stamp and a signed copy carrying an issued serial. Uses an in-memory SQLite database, so
// no real serial counter is touched and nothing is sent.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { createRepository } from '../src/storage/index.js';
import { renderForm, submitForm } from '../src/submit.js';
import { form1Values } from '../test/fixtures/values.js';

const cfg = loadConfig({ DRY_RUN: '1', OUT_DIR: process.env.OUT_DIR });
const form = loadRegistry(cfg.formsDir).get('tech-log-form1');
const repo = await createRepository({ dbPath: ':memory:' });
await repo.migrate();
await repo.upsertForm({ id: form.def.id, title: form.def.title, version: form.def.version, templateSha256: form.templateSha256 });
await repo.configureSerialScope({ scope: 'N123AB', prefix: '3AB ', padding: 6, startNumber: 123 });

const values = form1Values();
const airports = ['KTEB', 'KPBI', 'KBCT', 'KAPF', 'KMIA', 'KFXE', 'KSUA', 'KPBI', 'KTEB'];
for (let leg = 2; leg <= 8; leg++) {
  Object.assign(values, {
    [`leg${leg}_date`]: '2026-11-03',
    [`leg${leg}_regulation`]: leg % 2 ? '91' : '135',
    [`leg${leg}_pic`]: 'A. Testpilot',
    [`leg${leg}_sic`]: 'B. Samplecopilot',
    [`leg${leg}_pf`]: leg % 2 ? 'S' : 'P',
    [`leg${leg}_origin`]: airports[leg - 1],
    [`leg${leg}_destination`]: airports[leg],
    [`leg${leg}_approach_type`]: ['P', 'N', 'V', 'P N', 'N V', 'P', 'V'][leg - 2],
  });
  if (leg % 3 === 0) values[`leg${leg}_cargo_only`] = true;
  else if (leg !== 8) values[`leg${leg}_pax_count`] = String(leg + 1);
}

mkdirSync(cfg.outDir, { recursive: true });
const draft = await renderForm(form, { values });
const draftPath = path.join(cfg.outDir, draft.filename);
writeFileSync(draftPath, draft.pdf);
console.log(`draft preview: ${draftPath}`);

const signed = await submitForm({ form, body: { values, to: '', intentConfirmed: true }, config: cfg, repo });
if (signed.status !== 200) throw new Error(signed.body.error);
console.log(`signed: ${path.join(cfg.outDir, signed.body.filename)} (serial ${signed.body.serial})`);
await repo.close();
