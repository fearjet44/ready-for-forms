import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { loadRegistry } from '../src/forms/registry.js';
import { normalizeValues } from '../src/forms/values.js';
import { fillPdf } from '../src/pdf/fill.js';
import { form1Values } from './fixtures/values.js';
import { demoForm, demoValues } from './fixtures/acroform.js';
import { ellipseCenters, hexText, imageCount, pageContent } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

describe('fill: generic AcroForm path', () => {
  it('writes text (to every mapped name), checkbox and radio values; skips data-only fields', async () => {
    const form = await demoForm({ flatten: false });
    const { bytes } = await fillPdf(form, normalizeValues(form.def, demoValues()));
    const acro = (await PDFDocument.load(bytes)).getForm();
    assert.equal(acro.getTextField('crew_name').getText(), 'Alex Testpilot');
    assert.equal(acro.getTextField('crew_name_copy').getText(), 'Alex Testpilot');
    assert.equal(acro.getTextField('flight_date').getText(), '2026-11-03');
    assert.equal(acro.getCheckBox('fit_for_duty').isChecked(), true);
    assert.equal(acro.getRadioGroup('seat_group').getSelected(), 'Left');
    // The signature field is replaced by the drawn image.
    assert.throws(() => acro.getField('sig_box'));
    assert.ok(!(await pageContent(bytes)).includes(hexText('PIC')));
  });

  it('flattens by default, embeds the signature image, leaves no dangling annotations', async () => {
    const form = await demoForm();
    const { bytes, warnings } = await fillPdf(form, normalizeValues(form.def, demoValues()));
    const doc = await PDFDocument.load(bytes);
    assert.equal(doc.getForm().getFields().length, 0);
    assert.equal(await imageCount(bytes), 1);
    assert.deepEqual(warnings, []);
    assert.equal(doc.getTitle(), form.def.title);
    const annots = doc.getPage(0).node.Annots();
    for (let i = 0; i < (annots?.size() ?? 0); i++) assert.ok(doc.context.lookup(annots.get(i)));
  });

  it('replaces characters Helvetica cannot encode instead of throwing', async () => {
    const form = await demoForm({ flatten: false });
    const { bytes } = await fillPdf(form, normalizeValues(form.def, { ...demoValues(), crew_name: 'Alex \u2708 Testpilot' }));
    assert.equal((await PDFDocument.load(bytes)).getForm().getTextField('crew_name').getText(), 'Alex ? Testpilot');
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
    assert.deepEqual(ellipseCenters(content), [{ cx: 154.1, cy: 380.6 }]);
  });

  it('draws exactly one ellipse per single-select field, at the selected option', async () => {
    const values = {};
    for (let leg = 1; leg <= 8; leg++) {
      values[`leg${leg}_regulation`] = leg % 2 ? '91' : '135';
      values[`leg${leg}_pf`] = leg % 2 ? 'P' : 'S';
    }
    const content = await pageContent((await fillPdf(form, normalizeValues(form.def, values))).bytes);
    const centers = ellipseCenters(content);
    assert.equal(centers.length, 16);
    for (let leg = 1; leg <= 8; leg++) {
      for (const row of ['regulation', 'pf']) {
        const field = form.fieldsByName.get(`leg${leg}_${row}`);
        const [chosen, other] = [...field.options].sort((a) => (a.value === values[field.name] ? -1 : 1));
        assert.ok(centers.some((c) => c.cx === chosen.cx && c.cy === chosen.cy), `${field.name} not circled at ${chosen.value}`);
        assert.ok(!centers.some((c) => c.cx === other.cx && c.cy === other.cy), `${field.name} also circled ${other.value}`);
      }
    }
  });

  it('cargo only circles the printed C and writes 0 pax', async () => {
    const content = await pageContent((await fillPdf(form, normalizeValues(form.def, { leg2_cargo_only: true }))).bytes);
    const c = form.fieldsByName.get('leg2_cargo_only').circle;
    assert.deepEqual(ellipseCenters(content), [{ cx: c.cx, cy: c.cy }]);
    assert.ok(content.includes(hexText('0')));
    assert.ok(!content.includes(hexText('X')));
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
