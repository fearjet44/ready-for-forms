import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { validateFormDefinition } from '../src/forms/registry.js';
import { evaluateRules, evaluateStageRules, ruleConfigErrors } from '../src/forms/rules.js';
import genericHandler from '../src/forms/generic.js';
import { renderForm, submitForm } from '../src/submit.js';
import { evaluateFormRules, evaluateStageFormRules } from '../public/logic.js';

const f = (name, widget = 'text', extra = {}) => ({
  name,
  label: name,
  type: 'input',
  widget,
  source: 'data',
  ...extra,
});

describe('declarative rules: boot validation (ruleConfigErrors)', () => {
  const baseStaged = () => ({
    id: 'rules-staged',
    title: 'Rules Staged',
    template: 'template.pdf',
    fields: [
      f('phasePreflight', 'checkbox'),
      f('phaseFlight', 'checkbox'),
      f('sig0', 'signature'),
      f('notDeferred', 'checkbox'),
      f('cat', 'select', { options: ['A', 'B', 'C', 'D'] }),
      f('rieUsed', 'checkbox'),
      f('sig1', 'signature'),
      f('melCleared', 'checkbox'),
      f('dilUpdated', 'checkbox'),
      f('sig2', 'signature'),
    ],
    stages: [
      { id: 'report', fields: ['phasePreflight', 'phaseFlight', 'sig0'], signature: 'sig0' },
      {
        id: 'defer',
        fields: ['notDeferred', 'cat', 'rieUsed', 'sig1'],
        signature: 'sig1',
        skipIf: { field: 'notDeferred', equals: true },
      },
      { id: 'rts', fields: ['melCleared', 'dilUpdated', 'sig2'], signature: 'sig2' },
    ],
    rules: [
      { type: 'exactlyOne', fields: ['phasePreflight', 'phaseFlight'], message: 'Choose one discovery phase' },
      { type: 'forbiddenWhen', fields: ['rieUsed'], when: { field: 'cat', in: ['A', 'D'] } },
      { type: 'requiredWhen', fields: ['melCleared', 'dilUpdated'], when: { field: 'notDeferred', notEquals: true } },
    ],
  });

  it('accepts valid single-stage and multi-stage rule definitions', () => {
    assert.deepEqual(ruleConfigErrors(baseStaged()), []);
    validateFormDefinition(baseStaged());
  });

  it('rejects unknown types, bad fields, missing/bad when operators, cross-stage fields, and forward when.field', () => {
    assert.ok(ruleConfigErrors({ ...baseStaged(), rules: 'nope' }).some((e) => /must be an array/.test(e)));

    const badType = baseStaged();
    badType.rules = [{ type: 'atLeastTwo', fields: ['phasePreflight', 'phaseFlight'] }];
    assert.ok(ruleConfigErrors(badType).some((e) => /type must be one of/.test(e)));

    const unknownField = baseStaged();
    unknownField.rules = [{ type: 'exactlyOne', fields: ['phasePreflight', 'missing'] }];
    assert.ok(ruleConfigErrors(unknownField).some((e) => /unknown field/.test(e)));

    const dupField = baseStaged();
    dupField.rules = [{ type: 'atMostOne', fields: ['phasePreflight', 'phasePreflight'] }];
    assert.ok(ruleConfigErrors(dupField).some((e) => /duplicates/.test(e)));

    const missingWhen = baseStaged();
    missingWhen.rules = [{ type: 'requiredWhen', fields: ['melCleared'] }];
    assert.ok(ruleConfigErrors(missingWhen).some((e) => /requires a "when"/.test(e)));

    const twoOps = baseStaged();
    twoOps.rules = [{ type: 'requiredWhen', fields: ['melCleared'], when: { field: 'notDeferred', equals: false, notEquals: true } }];
    assert.ok(ruleConfigErrors(twoOps).some((e) => /specify exactly one/.test(e)));

    const badIn = baseStaged();
    badIn.rules = [{ type: 'forbiddenWhen', fields: ['rieUsed'], when: { field: 'cat', in: [] } }];
    assert.ok(ruleConfigErrors(badIn).some((e) => /non-empty array of scalars/.test(e)));

    const crossStage = baseStaged();
    crossStage.rules = [{ type: 'exactlyOne', fields: ['phasePreflight', 'rieUsed'] }];
    assert.ok(ruleConfigErrors(crossStage).some((e) => /belong to one stage/.test(e)));

    const forwardWhen = baseStaged();
    forwardWhen.rules = [{ type: 'requiredWhen', fields: ['rieUsed'], when: { field: 'melCleared', equals: true } }];
    assert.ok(ruleConfigErrors(forwardWhen).some((e) => /or an earlier one/.test(e)));
  });
});

describe('declarative rules: evaluation and client/server parity', () => {
  const def = {
    id: 'parity-form',
    title: 'Parity Form',
    template: 'template.pdf',
    fields: [
      f('p1', 'checkbox'),
      f('p2', 'checkbox'),
      f('optA', 'text'),
      f('optB', 'text'),
      f('sig0', 'signature'),
      f('notDeferred', 'checkbox'),
      f('cat', 'select', { options: ['A', 'B', 'C', 'D'] }),
      f('count', 'integer'),
      f('rieNA', 'checkbox'),
      f('rieUsed', 'checkbox'),
      f('sig1', 'signature'),
      f('melCleared', 'checkbox'),
      f('dilUpdated', 'checkbox'),
      f('extraNote', 'text'),
      f('sig2', 'signature'),
    ],
    stages: [
      { id: 's0', fields: ['p1', 'p2', 'optA', 'optB', 'sig0'], signature: 'sig0' },
      { id: 's1', fields: ['notDeferred', 'cat', 'count', 'rieNA', 'rieUsed', 'sig1'], signature: 'sig1', skipIf: { field: 'notDeferred', equals: true } },
      { id: 's2', fields: ['melCleared', 'dilUpdated', 'extraNote', 'sig2'], signature: 'sig2' },
    ],
    rules: [
      { type: 'exactlyOne', fields: ['p1', 'p2'], message: 'Pick one phase' },
      { type: 'atMostOne', fields: ['optA', 'optB'] },
      { type: 'exactlyOne', fields: ['rieNA', 'rieUsed'] },
      { type: 'forbiddenWhen', fields: ['rieUsed'], when: { field: 'cat', in: ['A', 'D'] }, message: 'RIE not allowed for Cat A/D' },
      { type: 'requiredWhen', fields: ['melCleared', 'dilUpdated'], when: { field: 'notDeferred', notEquals: true } },
      { type: 'requiredWhen', fields: ['extraNote'], when: { field: 'cat', equals: '' } },
      { type: 'forbiddenWhen', fields: ['extraNote'], when: { field: 'count', equals: 0 } },
    ],
  };

  it('produces identical errors on server and client across all rule types and when operators', () => {
    const cases = [
      { stage: 0, values: {}, expectCount: 1 },
      { stage: 0, values: { p1: true, p2: true, optA: 'x', optB: 'y' }, expectCount: 2 },
      { stage: 0, values: { p1: true, optA: 'only-one' }, expectCount: 0 },
      { stage: 1, values: { cat: 'A', rieUsed: true }, expectCount: 1 },
      { stage: 1, values: { cat: 'C', rieUsed: true }, expectCount: 0 },
      { stage: 1, values: { cat: 'D', rieNA: true, rieUsed: true }, expectCount: 2 },
      // Unchecked notDeferred counts as false (!== true) and empty cat counts as ""
      { stage: 2, values: {}, expectCount: 3 },
      { stage: 2, values: { cat: 'C', melCleared: true, dilUpdated: true }, expectCount: 0 },
      { stage: 2, values: { notDeferred: true, extraNote: 'note' }, expectCount: 0 },
      { stage: 2, values: { notDeferred: true, cat: 'B', count: '0', extraNote: 'forbidden' }, expectCount: 1 },
    ];

    for (const c of cases) {
      const serverErrs = evaluateStageRules(def, c.stage, c.values);
      const clientErrs = evaluateStageFormRules(def, c.stage, c.values);
      assert.deepEqual(clientErrs, serverErrs);
      assert.equal(serverErrs.length, c.expectCount, `case stage=${c.stage} values=${JSON.stringify(c.values)}: ${serverErrs.join('; ')}`);
    }

    const singleDef = { ...def, stages: undefined };
    for (const values of [{}, { p1: true, rieNA: true, cat: 'B', melCleared: true, dilUpdated: true }]) {
      assert.deepEqual(evaluateFormRules(singleDef, values), evaluateRules(singleDef, values));
    }
  });

  it('runs rules on single-stage submit but never on single-stage preview', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([200, 200]);
    const templateBytes = Buffer.from(await doc.save());
    const singleDef = {
      id: 'single-rules',
      title: 'Single Rules',
      template: 'template.pdf',
      fields: [f('a', 'checkbox'), f('b', 'checkbox')],
      rules: [{ type: 'exactlyOne', fields: ['a', 'b'], message: 'Pick A or B' }],
    };
    const form = {
      def: singleDef,
      templateBytes,
      templateSha256: '0'.repeat(64),
      handler: genericHandler,
      fieldsByName: new Map(singleDef.fields.map((x) => [x.name, x])),
    };

    // Preview succeeds even when neither A nor B is checked
    const preview = await renderForm(form, { values: {} });
    assert.ok(preview.pdf.length > 0);

    // Submit rejects when neither A nor B is checked, and succeeds when exactly one is checked
    await assert.rejects(
      () => submitForm({ form, body: { values: {}, to: '' }, config: { dryRun: true, outDir: '/tmp' } }),
      /Pick A or B/,
    );
    const ok = await submitForm({ form, body: { values: { a: true }, to: '' }, config: { dryRun: true, outDir: '/tmp' } });
    assert.equal(ok.status, 200);
  });
});
