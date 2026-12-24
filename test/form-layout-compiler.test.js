// Phase 1B (Issue #84): declarative starter-form layout compiler.
// Every spec here compiles in memory; nothing under forms/ is touched.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { PDFDocument, PDFTextField } from 'pdf-lib';

import { compileStarterForm, normalizeSpec, SERIAL_STAMP_RECT } from '../scripts/lib/form-layout.js';
import { compileForm, loadRegistry, validateFormDefinition, verifyTemplate } from '../src/forms/registry.js';
import { evaluateFormFormulas } from '../src/forms/formulas.js';
import { resolveStages } from '../src/forms/stages.js';
import { normalizeValues } from '../src/forms/values.js';
import { fillPdf } from '../src/pdf/fill.js';
import { stampSerial } from '../src/pdf/stamp.js';
import { fakeSignaturePng } from './fixtures/values.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO_ROOT, 'scripts', 'build-starter-forms.mjs');
const TMP_ROOT = mkdtempSync(path.join(tmpdir(), 'r4f-layout-test-'));
after(() => rmSync(TMP_ROOT, { recursive: true, force: true }));

/** Estimate-approval-style single-stage spec: rows, table with row-local formulas, summaryRow, serial. */
function estimateSpec() {
  return {
    id: 'estimate-approval',
    title: 'Estimate & Approval',
    description: 'Line-item estimate with customer acceptance',
    category: 'General Business',
    guestSigning: true,
    drafts: true,
    serial: { prefix: 'EST-', padding: 4, startNumber: 1001 },
    signing: { field: 'customer_signature', title: 'Customer Acceptance', requirePin: false },
    sections: [
      {
        id: 'job',
        title: 'Job Details',
        rows: [
          [
            { name: 'customer', label: 'Customer', required: true },
            { name: 'estimate_date', widget: 'date', label: 'Date' },
          ],
          [
            { name: 'site', label: 'Job Site', span: 2 },
            { name: 'contact_method', widget: 'select', label: 'Contact Method', options: ['Email', 'Phone', 'Text'] },
          ],
        ],
      },
      {
        id: 'scope',
        title: 'Scope of Work',
        notice: 'Describe each line item clearly.',
        rows: [[{ name: 'notes', widget: 'multiline', label: 'Notes', span: 3, rows: 3 }]],
        checkboxes: {
          columns: 2,
          items: [
            { name: 'includes_delivery', label: 'Delivery included' },
            { name: 'tax_exempt', label: 'Tax exempt' },
          ],
        },
      },
      {
        id: 'line-items',
        title: 'Line Items',
        table: {
          prefix: 'item',
          rows: 3,
          columns: [
            { key: 'desc', label: 'Item / Service', flex: 2 },
            { key: 'qty', label: 'Qty', widget: 'number' },
            { key: 'rate', label: 'Rate', widget: 'number' },
            { key: 'total', label: 'Total', widget: 'calculated', formula: 'ROUND(qty * rate, 2)', precision: 2 },
          ],
          summaryRow: [
            { name: 'subtotal', label: 'Subtotal', formula: 'SUM(item*_total)', precision: 2 },
            { name: 'tax_rate', label: 'Tax Rate', widget: 'number' },
            { name: 'grand_total', label: 'Grand Total', formula: 'ROUND(subtotal * (1 + tax_rate / 100), 2)', precision: 2 },
          ],
        },
      },
      {
        id: 'acceptance',
        title: 'Acceptance',
        paragraphs: ['By signing below, the customer accepts this estimate as written.'],
        rows: [
          [
            { name: 'customer_signature', widget: 'signature', label: 'Customer Signature', span: 2 },
            { name: 'signed_date', widget: 'date', label: 'Date Signed' },
          ],
        ],
      },
    ],
  };
}

/** Two-stage Requester -> Approver spec. */
function purchaseOrderSpec() {
  return {
    id: 'purchase-order',
    title: 'Purchase Order Request',
    description: 'Requester submits, approver signs',
    category: 'General Business',
    serial: { prefix: 'PO-', padding: 5, startNumber: 1 },
    sections: [
      {
        id: 'requester',
        title: 'Requester Details',
        notice: 'Complete all fields before requesting approval.',
        rows: [
          [
            { name: 'requester_name', label: 'Requester Name', required: true },
            { name: 'department', widget: 'select', label: 'Department', options: ['Ops', 'Maintenance', 'Admin'] },
          ],
          [{ name: 'vendor', label: 'Vendor', required: true, span: 2 }],
          [
            { name: 'need_by', widget: 'date', label: 'Need By' },
            { name: 'urgent', widget: 'checkbox', label: 'Urgent' },
          ],
        ],
      },
      {
        id: 'request-sign',
        title: 'Requester Sign-off',
        rows: [[{ name: 'requester_signature', widget: 'signature', label: 'Requester Signature', span: 2 }]],
      },
      {
        id: 'decision',
        title: 'Approval Decision',
        rows: [
          [
            {
              name: 'decision',
              widget: 'radio',
              label: 'Decision',
              options: [
                { label: 'Approve', value: 'approve', acroValue: 'A' },
                { label: 'Reject', value: 'reject', acroValue: 'R' },
              ],
            },
            { name: 'approved_amount', widget: 'number', label: 'Approved Amount' },
          ],
          [{ name: 'approver_signature', widget: 'signature', label: 'Approver Signature', span: 2 }],
        ],
      },
    ],
    stages: [
      {
        id: 'request',
        title: 'Request',
        sections: ['requester', 'request-sign'],
        signature: 'requester_signature',
        roles: ['admin'],
        allowSameSigner: false,
      },
      {
        id: 'approve',
        title: 'Approve',
        sections: ['decision'],
        signature: 'approver_signature',
        roles: ['admin'],
        requirePin: true,
        deliver: true,
      },
    ],
  };
}

/** Tall spec that must paginate across at least two pages. */
function tallSpec() {
  const sections = Array.from({ length: 6 }, (_, i) => ({
    id: `block-${i + 1}`,
    title: `Inspection Block ${i + 1}`,
    notice: 'Inspect each item and record findings.',
    rows: [
      [
        { name: `item_${i + 1}_a`, label: `Item ${i + 1}A` },
        { name: `item_${i + 1}_b`, widget: 'date', label: `Date ${i + 1}B` },
      ],
      [{ name: `notes_${i + 1}`, widget: 'multiline', label: `Notes ${i + 1}`, span: 2, rows: 2 }],
    ],
    checkboxes: {
      columns: 2,
      items: [
        { name: `chk_${i + 1}_x`, label: `Check X${i + 1}` },
        { name: `chk_${i + 1}_y`, label: `Check Y${i + 1}` },
      ],
    },
  }));
  sections.push({
    id: 'signoff',
    title: 'Sign-off',
    rows: [
      [
        { name: 'inspector_signature', widget: 'signature', label: 'Inspector Signature', span: 2 },
        { name: 'sign_date', widget: 'date', label: 'Date' },
      ],
    ],
  });
  return {
    id: 'safety-inspection',
    title: 'Safety Inspection',
    category: 'General Business',
    serial: { prefix: 'SI-', padding: 4 },
    sections,
    signing: { field: 'inspector_signature', title: 'Inspector Sign-off' },
  };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('starter-form compiler: single-stage estimate spec', () => {
  it('compiles with a matching templateSha256 and passes registry validation', async () => {
    const { def, pdfBytes, templateSha256 } = await compileStarterForm(estimateSpec());
    assert.equal(templateSha256, sha256(pdfBytes));
    assert.match(templateSha256, /^[0-9a-f]{64}$/);
    // Throws on any problem; returns the def otherwise.
    assert.equal(validateFormDefinition(def, { dirName: def.id }), def);
    const form = compileForm(def, { templateBytes: pdfBytes, templateSha256 });
    await verifyTemplate(form);
  });

  it('emits the global serial block with the shared stamp rect', async () => {
    const { def } = await compileStarterForm(estimateSpec());
    assert.equal(def.serial.scheme, 'global');
    assert.equal(def.serial.prefix, 'EST-');
    assert.deepEqual(def.serial.stamp, { page: 0, rect: SERIAL_STAMP_RECT });
    assert.equal(def.guestSigning, true);
    assert.equal(def.drafts, true);
    assert.equal(def.signing.field, 'customer_signature');
  });

  it('rewrites row-local table formulas and evaluates end to end', async () => {
    const { def } = await compileStarterForm(estimateSpec());
    const byName = new Map(def.fields.map((f) => [f.name, f]));
    assert.equal(byName.get('item1_total').formula, 'ROUND(item1_qty * item1_rate, 2)');
    assert.equal(byName.get('item3_total').formula, 'ROUND(item3_qty * item3_rate, 2)');
    assert.equal(byName.get('subtotal').formula, 'SUM(item*_total)');
    assert.equal(byName.get('item1_total').type, 'calculated');
    assert.equal(byName.get('item1_total').widget, 'text');

    const evaluated = evaluateFormFormulas(def, {
      item1_qty: '2',
      item1_rate: '25',
      item2_qty: '3',
      item2_rate: '80',
      tax_rate: '8.25',
    });
    assert.equal(Number(evaluated.item1_total).toFixed(2), '50.00');
    assert.equal(Number(evaluated.item2_total).toFixed(2), '240.00');
    assert.equal(Number(evaluated.subtotal).toFixed(2), '290.00');
    assert.equal(Number(evaluated.grand_total).toFixed(2), '313.93');
  });

  it('round-trips through fillPdf (with signature) and stampSerial', async () => {
    const { def, pdfBytes } = await compileStarterForm(estimateSpec());
    const form = compileForm(def, { templateBytes: pdfBytes, templateSha256: sha256(pdfBytes) });
    const values = normalizeValues(def, {
      customer: 'Acme HVAC',
      estimate_date: '2026-06-01',
      site: '12 Main St',
      contact_method: 'Email',
      notes: 'Full system tune-up',
      includes_delivery: true,
      item1_desc: 'Filter',
      item1_qty: '2',
      item1_rate: '25',
      tax_rate: '8.25',
      customer_signature: fakeSignaturePng(),
      signed_date: '2026-06-02',
    });
    const { bytes, warnings } = await fillPdf(form, values, { now: new Date('2026-06-02T12:00:00Z') });
    assert.deepEqual(warnings, []);
    // flatten: true is the default — the filled PDF carries no live form fields.
    const filled = await PDFDocument.load(bytes);
    assert.equal(filled.getForm().getFields().length, 0);

    const draft = await stampSerial(bytes, def.serial.stamp, '');
    const issued = await stampSerial(bytes, def.serial.stamp, 'EST-1001');
    const draftDoc = await PDFDocument.load(draft);
    const issuedDoc = await PDFDocument.load(issued);
    assert.equal(draftDoc.getPageCount(), 1);
    assert.equal(issuedDoc.getPageCount(), 1);
  });

  it('renders every supported widget as a real AcroForm field', async () => {
    const { def, pdfBytes } = await compileStarterForm(estimateSpec());
    const doc = await PDFDocument.load(pdfBytes);
    const acro = doc.getForm();
    assert.ok(acro.getFieldMaybe('customer') instanceof PDFTextField);
    assert.ok(acro.getFieldMaybe('estimate_date') instanceof PDFTextField);
    assert.ok(acro.getFieldMaybe('contact_method') instanceof PDFTextField); // select renders as text
    assert.ok(acro.getFieldMaybe('notes') instanceof PDFTextField);
    assert.ok(acro.getFieldMaybe('includes_delivery')); // checkbox
    assert.ok(acro.getFieldMaybe('customer_signature') instanceof PDFTextField); // signature = text field here
    assert.equal(def.fields.every((f) => f.source === 'acroform'), true);
    assert.equal(def.fields.every((f) => def.sections.some((s) => s.id === f.section)), true);
  });
});
describe('starter-form compiler: multi-stage spec', () => {
  it('compiles and passes validation, template verification and resolveStages', async () => {
    const { def, pdfBytes, templateSha256 } = await compileStarterForm(purchaseOrderSpec());
    assert.equal(validateFormDefinition(def, { dirName: def.id }), def);
    const form = compileForm(def, { templateBytes: pdfBytes, templateSha256 });
    await verifyTemplate(form);

    const { stages, fieldToStage } = resolveStages(def);
    assert.deepEqual(stages.map((s) => s.id), ['request', 'approve']);
    // Every field maps to exactly one stage.
    assert.equal(fieldToStage.size, def.fields.length);
    for (const f of def.fields) assert.ok(fieldToStage.has(f.name), `${f.name} missing from stage map`);
    assert.equal(stages[fieldToStage.get('requester_signature')].id, 'request');
    assert.equal(stages[fieldToStage.get('approver_signature')].id, 'approve');
    assert.equal(stages[fieldToStage.get('decision')].id, 'approve');
  });

  it('keeps stage signature fields as AcroForm widgets and stage metadata intact', async () => {
    const { def, pdfBytes } = await compileStarterForm(purchaseOrderSpec());
    const doc = await PDFDocument.load(pdfBytes);
    const acro = doc.getForm();
    assert.ok(acro.getFieldMaybe('requester_signature') instanceof PDFTextField);
    assert.ok(acro.getFieldMaybe('approver_signature') instanceof PDFTextField);
    assert.ok(acro.getFieldMaybe('urgent')); // checkbox
    assert.ok(acro.getFieldMaybe('decision')); // radio group

    const [request, approve] = def.stages;
    assert.equal(request.allowSameSigner, false);
    assert.equal(request.signature, 'requester_signature');
    assert.equal(approve.deliver, true);
    assert.equal(approve.requirePin, true);
    assert.equal(approve.signature, 'approver_signature');
    const radio = def.fields.find((f) => f.name === 'decision');
    assert.deepEqual(radio.options.map((o) => o.acroValue), ['A', 'R']);
    // Multi-stage forms never carry a top-level signing block.
    assert.equal(def.signing, undefined);
  });
});

describe('starter-form compiler: multi-page pagination', () => {
  it('paginates a tall spec and keeps every widget inside the page', async () => {
    const { def, pdfBytes, templateSha256 } = await compileStarterForm(tallSpec());
    const doc = await PDFDocument.load(pdfBytes);
    assert.ok(doc.getPageCount() >= 2, `expected >= 2 pages, got ${doc.getPageCount()}`);

    const FOOTER_CLEARANCE = 20;
    for (const f of doc.getForm().getFields()) {
      const widget = f.acroField.getWidgets()[0];
      const { x, y, width, height } = widget.getRectangle();
      assert.ok(x >= 0 && x + width <= 612, `${f.getName()} exceeds page width`);
      assert.ok(y >= FOOTER_CLEARANCE, `${f.getName()} sits below the footer margin (y=${y})`);
      assert.ok(y + height <= 792, `${f.getName()} exceeds the page height`);
    }

    const form = compileForm(def, { templateBytes: pdfBytes, templateSha256 });
    await verifyTemplate(form);
    const { bytes, warnings } = await fillPdf(form, normalizeValues(def, { item_1_a: 'OK' }), { now: new Date() });
    assert.deepEqual(warnings, []);
    assert.equal((await PDFDocument.load(bytes)).getPageCount(), doc.getPageCount());
  });
});

describe('starter-form compiler: determinism and guards', () => {
  it('produces byte-identical PDFs and identical form.json for the same spec', async () => {
    const spec = estimateSpec();
    const a = await compileStarterForm(spec);
    const b = await compileStarterForm(spec);
    assert.equal(a.templateSha256, b.templateSha256);
    assert.ok(Buffer.from(a.pdfBytes).equals(Buffer.from(b.pdfBytes)));
    assert.equal(JSON.stringify(a.def), JSON.stringify(b.def));
  });

  it('rejects invalid specs loudly, with every problem listed', async () => {
    const base = () => ({
      id: 'guard-test',
      title: 'Guard Test',
      sections: [{ id: 's1', title: 'S1', rows: [[{ name: 'a', label: 'A' }]] }],
    });
    const bad = [
      ['invalid id', () => ({ ...base(), id: 'Bad Id!' }), /must match/],
      ['unknown widget', () => ({ ...base(), sections: [{ id: 's1', title: 'S1', rows: [[{ name: 'a', widget: 'slider', label: 'A' }]] }] }), /unknown widget "slider"/],
      ['duplicate field names', () => ({ ...base(), sections: [{ id: 's1', title: 'S1', rows: [[{ name: 'a', label: 'A' }, { name: 'a', label: 'A2' }]] }] }), /duplicate field name/],
      ['signing + stages', () => ({
        ...base(),
        signing: { field: 'sig' },
        stages: [{ id: 'st', sections: ['s1'], signature: 'sig' }],
        sections: [{ id: 's1', title: 'S1', rows: [[{ name: 'sig', widget: 'signature', label: 'Sig' }]] }],
      }), /mutually exclusive/],
      ['guestSigning + stages', () => ({
        ...base(),
        guestSigning: true,
        stages: [{ id: 'st', sections: ['s1'], signature: 'sig' }],
        sections: [{ id: 's1', title: 'S1', rows: [[{ name: 'sig', widget: 'signature', label: 'Sig' }]] }],
      }), /not supported with multi-stage/],
      ['invalid formula', () => ({ ...base(), sections: [{ id: 's1', title: 'S1', rows: [[{ name: 'calc', widget: 'calculated', label: 'C', formula: 'ROUND(((, 2)' }]] }] }), /invalid formula/],
      ['empty sections', () => ({ ...base(), sections: [] }), /non-empty array/],
    ];
    for (const [label, make, pattern] of bad) {
      await assert.rejects(() => compileStarterForm(make()), new RegExp(`Invalid starter-form spec[\\s\\S]*${pattern.source}`), label);
    }
  });

  it('normalizeSpec throws with every problem listed at once', () => {
    assert.throws(
      () => normalizeSpec({ id: 'S 1!', title: '', sections: [] }),
      (err) => /must match/.test(err.message) && /title is required/.test(err.message) && /non-empty array/.test(err.message),
    );
  });
});

describe('starter-form CLI (scripts/build-starter-forms.mjs)', () => {
  function runCli(args, opts = {}) {
    return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: REPO_ROOT, ...opts });
  }

  function writeSpec(dir, name, spec) {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    writeFileSync(file, `export default ${JSON.stringify(spec, null, 2)};\n`);
    return file;
  }

  it('exits 0 with a status message when the specs dir is empty or missing', () => {
    const emptyDir = path.join(TMP_ROOT, 'empty-specs');
    mkdirSync(emptyDir, { recursive: true });
    const outDir = path.join(TMP_ROOT, 'cli-empty-out');
    const emptyRun = runCli(['--specs-dir', emptyDir, '--out-dir', outDir]);
    assert.equal(emptyRun.status, 0, emptyRun.stderr);
    assert.match(emptyRun.stdout, /No starter-form specs found/);

    const missingRun = runCli(['--specs-dir', path.join(TMP_ROOT, 'nope'), '--out-dir', outDir]);
    assert.equal(missingRun.status, 0, missingRun.stderr);
    assert.match(missingRun.stdout, /No starter-form specs found/);
    assert.equal(existsSync(outDir), false);
  });

  it('builds <id>/template.pdf + <id>/form.json that loadRegistry can read', () => {
    const specsDir = path.join(TMP_ROOT, 'cli-specs');
    const outDir = path.join(TMP_ROOT, 'cli-out');
    writeSpec(specsDir, 'estimate-approval.mjs', estimateSpec());
    writeSpec(specsDir, 'purchase-order.mjs', purchaseOrderSpec());

    const run = runCli(['--specs-dir', specsDir, '--out-dir', outDir]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Built 2 starter-form spec/);

    for (const id of ['estimate-approval', 'purchase-order']) {
      const templatePath = path.join(outDir, id, 'template.pdf');
      const jsonPath = path.join(outDir, id, 'form.json');
      assert.ok(existsSync(templatePath), `${id}/template.pdf missing`);
      assert.ok(existsSync(jsonPath), `${id}/form.json missing`);
      const def = JSON.parse(readFileSync(jsonPath, 'utf8'));
      assert.equal(def.template, 'template.pdf');
      assert.equal(def.templateSha256, sha256(readFileSync(templatePath)));
    }

    const registry = loadRegistry(outDir);
    assert.ok(registry.get('estimate-approval'));
    assert.ok(registry.get('purchase-order'));
  });

  it('--check passes when up to date and fails on drift or missing output', () => {
    const specsDir = path.join(TMP_ROOT, 'cli-check-specs');
    const outDir = path.join(TMP_ROOT, 'cli-check-out');
    writeSpec(specsDir, 'estimate-approval.mjs', estimateSpec());

    const build = runCli(['--specs-dir', specsDir, '--out-dir', outDir]);
    assert.equal(build.status, 0, build.stderr);

    const check = runCli(['--specs-dir', specsDir, '--out-dir', outDir, '--check']);
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /up to date/);

    // Drifted form.json must fail the check.
    const jsonPath = path.join(outDir, 'estimate-approval', 'form.json');
    writeFileSync(jsonPath, `${readFileSync(jsonPath, 'utf8')}\n// drifted\n`);
    const drifted = runCli(['--specs-dir', specsDir, '--out-dir', outDir, '--check']);
    assert.equal(drifted.status, 1);
    assert.match(drifted.stderr, /form\.json is out of date/);

    // Missing template must fail the check too.
    rmSync(path.join(outDir, 'estimate-approval', 'template.pdf'));
    const missing = runCli(['--specs-dir', specsDir, '--out-dir', outDir, '--check']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /template\.pdf is missing/);
  });

  it('accepts explicit spec paths and --spec flags, and fails on invalid specs', () => {
    const specsDir = path.join(TMP_ROOT, 'cli-explicit-specs');
    const outDir = path.join(TMP_ROOT, 'cli-explicit-out');
    const good = writeSpec(specsDir, 'estimate-approval.mjs', estimateSpec());
    writeSpec(specsDir, 'broken.mjs', { id: 'Broken Id', title: '', sections: [] });

    const positional = runCli([good, '--out-dir', outDir]);
    assert.equal(positional.status, 0, positional.stderr);
    assert.ok(existsSync(path.join(outDir, 'estimate-approval', 'template.pdf')));

    const flag = runCli(['--spec', good, '--out-dir', outDir, '--check']);
    assert.equal(flag.status, 0, flag.stderr);

    const broken = runCli([path.join(specsDir, 'broken.mjs'), '--out-dir', outDir]);
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /Invalid starter-form spec/);
  });
});
