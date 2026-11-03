import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { interpolate, normalizeValues, safeFilename } from '../src/forms/values.js';
import { demoDef, demoValues } from './fixtures/acroform.js';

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
