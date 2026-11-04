import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { interpolate, normalizeValues, safeFilename } from '../src/forms/values.js';
import { demoDef, demoValues } from './fixtures/acroform.js';
import { loadRegistry } from '../src/forms/registry.js';

describe('normalizeValues', () => {
  it('accepts a complete submission', () => {
    const out = normalizeValues(demoDef, demoValues());
    assert.equal(out.crew_name, 'Alex Testpilot');
    assert.equal(out.fit_for_duty, true);
    assert.equal(out.seat, 'left');
    assert.equal(out.role, 'PIC');
  });

  it('reports missing required fields', () => {
    const v = demoValues();
    delete v.crew_name;
    delete v.flight_date;
    assert.throws(
      () => normalizeValues(demoDef, v),
      (err) => err.status === 400 && err.errors.includes('crew_name is required') && err.errors.includes('flight_date is required'),
    );
  });

  it('restricts radio and select values to their options', () => {
    assert.throws(() => normalizeValues(demoDef, { ...demoValues(), seat: 'jump' }), /seat must be one of left, right/);
    assert.throws(() => normalizeValues(demoDef, { ...demoValues(), role: 'Captain' }), /role must be one of PIC, SIC/);
    assert.equal(normalizeValues(demoDef, { ...demoValues(), role: '' }).role, undefined);
  });

  it('rejects unknown fields and non-PNG signatures', () => {
    assert.throws(() => normalizeValues(demoDef, { ...demoValues(), extra: 'x' }), /unknown field "extra"/);
    assert.throws(() => normalizeValues(demoDef, { ...demoValues(), signature: 'data:image/jpeg;base64,AAAA' }), /PNG data URL/);
  });

  it('coerces checkbox strings and numbers, trims text', () => {
    const out = normalizeValues(demoDef, { ...demoValues(), fit_for_duty: 'on', crew_name: '  Alex Testpilot ', flight_date: 20261103 });
    assert.equal(out.fit_for_duty, true);
    assert.equal(out.crew_name, 'Alex Testpilot');
    assert.equal(out.flight_date, '20261103');
  });

  it('rejects non-object values', () => {
    assert.throws(() => normalizeValues(demoDef, null), /values must be an object/);
    assert.throws(() => normalizeValues(demoDef, []), /values must be an object/);
  });
});

describe('normalizeValues: Form 1 circled options and pax/cargo', () => {
  const def = loadRegistry(new URL('../forms/', import.meta.url).pathname).get('tech-log-form1').def;
  const bad = (values, re) => assert.throws(() => normalizeValues(def, values), (err) => err.status === 400 && err.errors.some((e) => re.test(e)));

  it('radio exclusivity: Regulation and PF accept exactly one printed option', () => {
    assert.equal(normalizeValues(def, { leg1_regulation: '135' }).leg1_regulation, '135');
    assert.equal(normalizeValues(def, { leg3_pf: 's' }).leg3_pf, 'S');
    for (const v of ['91 135', '91,135', '91/135', '121']) bad({ leg1_regulation: v }, /^leg1_regulation must be one of 91, 135$/);
    for (const v of ['P S', 'PS', 'X']) bad({ leg2_pf: v }, /^leg2_pf must be one of P, S$/);
    // Cleared (tapped again) is simply absent.
    assert.equal(normalizeValues(def, { leg1_regulation: '' }).leg1_regulation, undefined);
  });

  it('Approach Type remains multi-select', () => {
    assert.equal(normalizeValues(def, { leg8_approach_type: 'P N' }).leg8_approach_type, 'P N');
  });

  it('pax count must be a non-negative whole number', () => {
    assert.equal(normalizeValues(def, { leg1_pax_count: '07' }).leg1_pax_count, '7');
    assert.equal(normalizeValues(def, { leg1_pax_count: 12 }).leg1_pax_count, '12');
    assert.equal(normalizeValues(def, { leg1_pax_count: '0' }).leg1_pax_count, '0');
    for (const v of ['-1', '2.5', 'four', '1e2', '1000', -3]) bad({ leg1_pax_count: v }, /^leg1_pax_count must be a whole number from 0 to 999$/);
  });

  it('cargo only forces pax to 0 and rejects a conflicting pax count', () => {
    assert.deepEqual(normalizeValues(def, { leg2_cargo_only: true }), { leg2_cargo_only: true, leg2_pax_count: '0' });
    assert.deepEqual(normalizeValues(def, { leg2_cargo_only: 'on', leg2_pax_count: '0' }), { leg2_cargo_only: true, leg2_pax_count: '0' });
    bad({ leg2_cargo_only: true, leg2_pax_count: '4' }, /^leg2_pax_count must be 0 when leg2_cargo_only is set$/);
    // Only the same leg is affected, and unchecked cargo leaves pax alone.
    assert.deepEqual(normalizeValues(def, { leg2_cargo_only: true, leg3_pax_count: '4' }), { leg2_cargo_only: true, leg2_pax_count: '0', leg3_pax_count: '4' });
    assert.deepEqual(normalizeValues(def, { leg2_cargo_only: false, leg2_pax_count: '4' }), { leg2_pax_count: '4' });
  });
});

describe('interpolate / safeFilename', () => {
  it('fills placeholders and today', () => {
    const s = interpolate('{a}-{missing}-{today}', { a: 'X' }, { today: new Date('2026-11-03T12:00:00Z') });
    assert.equal(s, 'X--2026-11-03');
  });

  it('produces safe pdf filenames', () => {
    assert.equal(safeFilename('tech log / N123AB'), 'tech-log-N123AB.pdf');
    assert.equal(safeFilename('a--b-.pdf'), 'a-b.pdf');
    assert.equal(safeFilename(''), 'form.pdf');
  });
});
