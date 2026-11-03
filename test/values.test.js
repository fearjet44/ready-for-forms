import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { interpolate, normalizeValues, safeFilename } from '../src/forms/values.js';
import { loadRegistry } from '../src/forms/registry.js';
import { cdcValues } from './fixtures/values.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);
const cdc = registry.get('cdc-attachment-a').def;

describe('normalizeValues', () => {
  it('accepts a complete CDC submission', () => {
    const out = normalizeValues(cdc, cdcValues());
    assert.equal(out.passenger_name, 'Jane Testpassenger');
    assert.equal(out.attest_vaccinated, true);
    assert.equal(out.attest_excepted, undefined);
  });

  it('reports missing required fields', () => {
    const v = cdcValues();
    delete v.passenger_name;
    delete v.signature;
    assert.throws(
      () => normalizeValues(cdc, v),
      (err) => err.status === 400 && err.errors.includes('passenger_name is required') && err.errors.includes('signature is required'),
    );
  });

  it('requires exactly one attestation box', () => {
    const none = { ...cdcValues(), attest_vaccinated: false };
    assert.throws(() => normalizeValues(cdc, none), /one of attest_vaccinated, attest_excepted is required/);
    const both = { ...cdcValues(), attest_excepted: true };
    assert.throws(() => normalizeValues(cdc, both), /only one of/);
  });

  it('rejects unknown fields and non-PNG signatures', () => {
    assert.throws(() => normalizeValues(cdc, { ...cdcValues(), extra: 'x' }), /unknown field "extra"/);
    assert.throws(() => normalizeValues(cdc, { ...cdcValues(), signature: 'data:image/jpeg;base64,AAAA' }), /PNG data URL/);
  });

  it('coerces checkbox strings and numbers, trims text', () => {
    const out = normalizeValues(cdc, { ...cdcValues(), attest_vaccinated: 'on', passenger_name: '  Jane Testpassenger ', operator: 42 });
    assert.equal(out.attest_vaccinated, true);
    assert.equal(out.passenger_name, 'Jane Testpassenger');
    assert.equal(out.operator, '42');
  });

  it('rejects non-object values', () => {
    assert.throws(() => normalizeValues(cdc, null), /values must be an object/);
    assert.throws(() => normalizeValues(cdc, []), /values must be an object/);
  });
});

describe('interpolate / safeFilename', () => {
  it('fills placeholders and today', () => {
    const s = interpolate('{a}-{missing}-{today}', { a: 'X' }, { today: new Date('2026-11-03T12:00:00Z') });
    assert.equal(s, 'X--2026-11-03');
  });

  it('produces safe pdf filenames', () => {
    assert.equal(safeFilename('cdc attachment / Jane Testpassenger'), 'cdc-attachment-Jane-Testpassenger.pdf');
    assert.equal(safeFilename('a--b-.pdf'), 'a-b.pdf');
    assert.equal(safeFilename(''), 'form.pdf');
  });
});
