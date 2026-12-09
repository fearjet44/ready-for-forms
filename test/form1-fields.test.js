import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractAcroFields } from '../src/pdf/inspect.js';

const dir = new URL('../forms/tech-log-form1/', import.meta.url);
const def = JSON.parse(readFileSync(new URL('form.json', dir), 'utf8'));
const template = readFileSync(new URL('template.pdf', dir));

describe('tech-log-form1 field map', () => {
  it('template is the supplied blank Form 1: one 792x612 page, AcroForm dict with zero fields', async () => {
    const info = await extractAcroFields(template);
    assert.equal(info.pageCount, 1);
    assert.equal(info.hasAcroForm, true);
    assert.equal(info.fields.length, 0);
    assert.equal(def.acroForm.fieldCount, info.fields.length);
  });

  it('defines 279 overlay fields: 23 header/sign-off + 8 legs x 32 rows', () => {
    assert.equal(def.fields.length, 279);
    assert.equal(def.fields.filter((f) => !f.grid).length, 23);
    assert.equal(def.grid.legs, 8);
    assert.equal(def.grid.rows.length, 32);
    assert.equal(def.fields.filter((f) => f.grid).length, 8 * 32);
    for (let leg = 1; leg <= 8; leg++) {
      assert.equal(def.fields.filter((f) => f.grid?.leg === leg).length, 32);
    }
  });

  it('marks the 29 Form 1 total fields as calculated with declarative formulas', () => {
    const calc = def.fields.filter((f) => f.type === 'calculated');
    assert.equal(calc.length, 29);
    assert.equal(def.fields.filter((f) => f.type === 'input').length, 250);
    for (const f of calc) {
      assert.equal(typeof f.formula, 'string');
      assert.ok(f.formula.length > 0);
    }
    assert.equal(def.fields.find((f) => f.name === 'leg1_block_total').format, 'TENTHS');
    assert.equal(def.fields.find((f) => f.name === 'leg1_duty_total').format, 'TENTHS');
    assert.equal(def.fields.find((f) => f.name === 'leg1_flight_total').format, 'decimal');
    assert.equal(def.fields.find((f) => f.name === 'leg1_flight_total').precision, 1);
    assert.equal(def.fields.find((f) => f.name === 'airframe_hours_this_page').formula, 'SUM(leg*_flight_total)');
    assert.equal(def.fields.find((f) => f.name === 'aircraft_landings_this_page').precision, 0);
  });

  it('keeps every rect on the page and leg columns left-to-right', () => {
    for (const f of def.fields) {
      const [x, y, w, h] = f.rect;
      assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 792 && y + h <= 612, `${f.name} rect out of page`);
    }
    const originX = Array.from({ length: 8 }, (_, i) => def.fields.find((f) => f.name === `leg${i + 1}_origin`).rect[0]);
    assert.deepEqual([...originX].sort((a, b) => a - b), originX);
  });

  it('leg cells in the same column do not overlap vertically', () => {
    const leg1 = def.fields.filter((f) => f.grid?.leg === 1 && !f.widget.includes('choice'));
    const byRow = new Map();
    for (const f of leg1) {
      const [x, y, w, h] = f.rect;
      for (const g of byRow.values()) {
        const [gx, gy, gw, gh] = g.rect;
        const overlapX = x < gx + gw && gx < x + w;
        const overlapY = y < gy + gh - 0.5 && gy < y + h - 0.5;
        assert.ok(!(overlapX && overlapY), `${f.name} overlaps ${g.name}`);
      }
      byRow.set(f.name, f);
    }
  });

  it('Regulation and Pilot Flying are single-select; Approach Type stays multi-select', () => {
    for (let leg = 1; leg <= 8; leg++) {
      const get = (row) => def.fields.find((f) => f.name === `leg${leg}_${row}`);
      assert.deepEqual(get('regulation').options.map((o) => o.value), ['91', '135']);
      assert.deepEqual(get('pf').options.map((o) => o.value), ['P', 'S']);
      assert.equal(get('regulation').multiple, undefined);
      assert.equal(get('pf').multiple, undefined);
      assert.equal(get('approach_type').multiple, true);
    }
  });

  it('centres circled options on the printed glyphs measured from the template', () => {
    // ArialMT 7.2pt glyph boxes (pymupdf), leg 1; cy is half the cap height above the baseline.
    const at = (name, value) => def.fields.find((f) => f.name === name).options.find((o) => o.value === value);
    assert.deepEqual([at('leg1_regulation', '91').cx, at('leg1_regulation', '91').cy], [136.1, 380.6]);
    assert.deepEqual([at('leg1_regulation', '135').cx, at('leg1_regulation', '135').cy], [154.1, 380.6]);
    assert.deepEqual([at('leg1_pf', 'P').cx, at('leg1_pf', 'S').cx, at('leg1_pf', 'P').cy], [137.4, 154.5, 336.5]);
    assert.deepEqual([at('leg1_approach_type', 'P').cx, at('leg1_approach_type', 'V').cx], [134.7, 155.4]);
    // Approach options are printed 0.9pt further left in legs 7 and 8.
    assert.equal(at('leg7_approach_type', 'P').cx, 442.8 + 15.0);
    const c = def.fields.find((f) => f.name === 'leg1_cargo_only').circle;
    assert.deepEqual([c.cx, c.cy], [161.9, 321.2]);
  });

  it('keeps every ellipse inside its leg cell', () => {
    for (const f of def.fields.filter((g) => g.options || g.circle)) {
      const [, y, , h] = f.rect; // grid rects span the full printed row height
      const left = 118.8 + 54 * (f.grid.leg - 1);
      for (const o of f.options || [f.circle]) {
        const what = `${f.name} ${o.value ?? 'circle'}`;
        assert.ok(o.cx - o.rx >= left && o.cx + o.rx <= left + 53.1, `${what} spills sideways`);
        assert.ok(o.cy - o.ry >= y - 0.5 && o.cy + o.ry <= y + h + 0.5, `${what} spills vertically`);
      }
    }
  });

  it('# Pax/Cargo is a numeric pax count plus a Cargo-only checkbox that forces that leg to 0 pax', () => {
    for (let leg = 1; leg <= 8; leg++) {
      const pax = def.fields.find((f) => f.name === `leg${leg}_pax_count`);
      const cargo = def.fields.find((f) => f.name === `leg${leg}_cargo_only`);
      assert.deepEqual([pax.widget, pax.min, pax.max], ['integer', 0, 999]);
      assert.equal(cargo.widget, 'checkbox');
      assert.deepEqual(cargo.whenChecked, { [`leg${leg}_pax_count`]: '0' });
    }
    assert.ok(!def.fields.some((f) => f.name.includes('pax_cargo')));
  });

  it('signs with the Returning signature only; the Accepting block is left unwired', () => {
    assert.equal(def.signing.field, 'return_signature');
    assert.equal(def.signing.requirePin, true);
    assert.equal(typeof def.signing.intent, 'string');
    assert.equal(def.fields.find((f) => f.name === 'return_signature').widget, 'signature');
    assert.ok(!def.fields.some((f) => f.name.startsWith('accept_')));
  });

  it('defines tail-derived per-tail prefix defaults without hardcoding org scheme in form.json', () => {
    assert.deepEqual(
      { ...def.serial, stamp: undefined },
      { scopeField: 'tail', prefix: '{tail:3} ', padding: 6, startNumber: 1, stamp: undefined },
    );
    const [x, y, w, h] = def.serial.stamp.rect;
    // Above the grid's top border (y = 558.9) and inside the page.
    assert.ok(y > 558.9 && y + h < 612 && x + w <= 792);
  });

  it('field names are unique and machine-friendly', () => {
    const names = def.fields.map((f) => f.name);
    assert.equal(new Set(names).size, names.length);
    assert.ok(names.every((n) => /^[a-z0-9_]+$/.test(n)));
  });
});
