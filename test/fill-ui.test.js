import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { choiceSelected, forcedValues, serialStampText, toggleChoice, wholeNumberOk } from '../public/logic.js';

describe('fill page logic (generic forms)', () => {
  it('single-select circled options behave like radio buttons that can be cleared', () => {
    let v = '';
    v = toggleChoice(v, '91');
    assert.equal(v, '91');
    v = toggleChoice(v, '135');
    assert.equal(v, '135', 'selecting another option replaces the first');
    assert.equal(choiceSelected(v, '91'), false);
    v = toggleChoice(v, '135');
    assert.equal(v, '', 'tapping the selected option again clears it');
  });

  it('multi-select toggles each option and keeps the printed order', () => {
    const opts = { multiple: true, options: ['P', 'N', 'V'] };
    let v = toggleChoice('', 'V', opts);
    v = toggleChoice(v, 'P', opts);
    assert.equal(v, 'P V');
    assert.equal(toggleChoice(v, 'V', opts), 'P');
  });

  it('checks pax counts as non-negative whole numbers', () => {
    const pax = { min: 0, max: 999 };
    for (const ok of ['', '0', '7', '012', '999']) assert.equal(wholeNumberOk(ok, pax), true, ok);
    for (const bad of ['-1', '2.5', 'four', '1000', '1e2']) assert.equal(wholeNumberOk(bad, pax), false, bad);
  });

  it('Cargo only forces pax to 0 and locks it; unchecking releases it', () => {
    const cargo = { whenChecked: { leg1_pax_count: '0' } };
    assert.deepEqual(forcedValues(cargo, true), [{ name: 'leg1_pax_count', value: '0', locked: true }]);
    assert.deepEqual(forcedValues(cargo, false), [{ name: 'leg1_pax_count', value: '', locked: false }]);
  });

  it('shows DRAFT until a serial is issued at signing', () => {
    assert.equal(serialStampText(null), 'DRAFT');
    assert.equal(serialStampText('2AB 000123'), '2AB 000123');
  });

  it('the page renders choices as toggles, integers with the numeric keypad, and the serial stamp', async () => {
    const js = await readFile(new URL('../public/fill.js', import.meta.url), 'utf8');
    const html = await readFile(new URL('../public/fill.html', import.meta.url), 'utf8');
    assert.match(js, /if \(f\.widget === 'choice'\) cell = renderChoice\(f, \{ compact: true \}\)/);
    assert.match(js, /inputMode: 'numeric'/);
    assert.match(js, /if \(signedSerial\) \$\('send'\)\.disabled = true/);
    assert.match(html, /id="serialStamp"/);
    assert.doesNotMatch(js, /placeholder = f\.options/);
  });
});
