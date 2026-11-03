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

  it('defines 281 overlay fields: 25 header/sign-off + 8 legs x 32 rows', () => {
    assert.equal(def.fields.length, 281);
    assert.equal(def.grid.legs, 8);
    assert.equal(def.grid.rows.length, 32);
    assert.equal(def.fields.filter((f) => f.grid).length, 8 * 32);
    for (let leg = 1; leg <= 8; leg++) {
      assert.equal(def.fields.filter((f) => f.grid?.leg === leg).length, 32);
    }
  });

  it("marks every field type 'input' (calculated fields arrive in M3)", () => {
    assert.ok(def.fields.every((f) => f.type === 'input'));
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

  it('field names are unique and machine-friendly', () => {
    const names = def.fields.map((f) => f.name);
    assert.equal(new Set(names).size, names.length);
    assert.ok(names.every((n) => /^[a-z0-9_]+$/.test(n)));
  });
});
