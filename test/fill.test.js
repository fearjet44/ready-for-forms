import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { loadRegistry } from '../src/forms/registry.js';
import { normalizeValues } from '../src/forms/values.js';
import { fillPdf } from '../src/pdf/fill.js';
import { cdcValues, form1Values } from './fixtures/values.js';
import { hexText, imageCount, pageContent } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

describe('fill: cdc-attachment-a', () => {
  const form = registry.get('cdc-attachment-a');

  it('writes AcroForm values (verified on an unflattened render)', async () => {
    const unflattened = { ...form, def: { ...form.def, flatten: false } };
    const { bytes } = await fillPdf(unflattened, normalizeValues(form.def, cdcValues()));
    const acro = (await PDFDocument.load(bytes)).getForm();
    assert.equal(acro.getTextField('passenger_name').getText(), 'Jane Testpassenger');
    assert.equal(acro.getTextField('tail_number').getText(), 'N123AB');
    assert.equal(acro.getCheckBox('attest_vaccinated').isChecked(), true);
    assert.equal(acro.getCheckBox('attest_excepted').isChecked(), false);
    // The signature placeholder field is replaced by the drawn image.
    assert.throws(() => acro.getField('signature'));
  });

  it('flattens by default and embeds the signature image', async () => {
    const { bytes, warnings } = await fillPdf(form, normalizeValues(form.def, cdcValues()));
    const doc = await PDFDocument.load(bytes);
    assert.equal(doc.getForm().getFields().length, 0);
    assert.equal(doc.getPageCount(), 1);
    assert.equal(await imageCount(bytes), 1);
    assert.deepEqual(warnings, []);
    assert.equal(doc.getTitle(), form.def.title);
  });

  it('leaves no dangling annotation references after flattening', async () => {
    const { bytes } = await fillPdf(form, normalizeValues(form.def, cdcValues()));
    const doc = await PDFDocument.load(bytes);
    const annots = doc.getPage(0).node.Annots();
    for (let i = 0; i < (annots?.size() ?? 0); i++) assert.ok(doc.context.lookup(annots.get(i)));
  });

  it('replaces characters Helvetica cannot encode instead of throwing', async () => {
    const values = normalizeValues(form.def, { ...cdcValues(), operator: 'Test Air \u2708 Ops' });
    const unflattened = { ...form, def: { ...form.def, flatten: false } };
    const { bytes } = await fillPdf(unflattened, values);
    assert.equal((await PDFDocument.load(bytes)).getForm().getTextField('operator').getText(), 'Test Air ? Ops');
  });
});

describe('fill: tech-log-form1', () => {
  const form = registry.get('tech-log-form1');

  it('renders a one-page landscape PDF with overlay text', async () => {
    const { bytes, warnings } = await fillPdf(form, normalizeValues(form.def, form1Values()));
    const doc = await PDFDocument.load(bytes);
    assert.equal(doc.getPageCount(), 1);
    const { width, height } = doc.getPage(0).getSize();
    assert.deepEqual([width, height], [792, 612]);
    const content = await pageContent(bytes);
    for (const s of ['N123AB', 'KTEB', 'KPBI', 'A. Testpilot', '4523.8', '28.4']) {
      assert.ok(content.includes(hexText(s)), `expected "${s}" in page content`);
    }
    assert.deepEqual(warnings, []);
  });

  it('circles printed options for choice fields instead of writing text', async () => {
    const values = normalizeValues(form.def, { leg1_regulation: '135' });
    const content = await pageContent((await fillPdf(form, values)).bytes);
    assert.ok(!content.includes(hexText('135')));
    // drawEllipse emits Bezier curve operators.
    assert.ok((content.match(/ c\n/g) || []).length >= 4);
  });

  it('falls back to text when a choice value matches no printed option', async () => {
    const values = normalizeValues(form.def, { leg2_approach_type: 'ILS' });
    const content = await pageContent((await fillPdf(form, values)).bytes);
    assert.ok(content.includes(hexText('ILS')));
  });

  it('shrinks long values to fit and truncates past the minimum size', async () => {
    const values = normalizeValues(form.def, {
      leg1_pic: 'Alexandra Testpilot',
      leg1_origin: 'THIS VALUE IS FAR TOO LONG FOR A 53 POINT CELL EVEN AT MINIMUM SIZE',
    });
    const { warnings } = await fillPdf(form, values);
    assert.deepEqual(warnings, ['leg1_origin truncated to fit']);
  });

  it('wraps remarks onto the ruled lines and warns on overflow', async () => {
    const values = normalizeValues(form.def, { remarks: 'Fake remark line. '.repeat(100) });
    const { warnings } = await fillPdf(form, values);
    assert.deepEqual(warnings, ['remarks truncated to 14 lines']);
  });

  it('leaves the template untouched when no values are given', async () => {
    const { bytes } = await fillPdf(form, {});
    const doc = await PDFDocument.load(bytes);
    assert.equal(doc.getPageCount(), 1);
  });
});
