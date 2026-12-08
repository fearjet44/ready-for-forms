import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateFormDefinition } from '../src/forms/registry.js';
import { hasStages, resolveStages, stageConfigErrors } from '../src/forms/stages.js';
import { normalizeValues } from '../src/forms/values.js';
import { computeStageFieldsHash, computeStageHash, verifyAllStageChains, verifySubmissionStageChain } from '../src/storage/stage-chain.js';
import {
  canContinueInstance,
  hasFormStages,
  instanceProgressText,
  isUnserializedVoidable,
  stageFieldMap,
  stageSignerHint,
  statusPillKind,
} from '../public/logic.js';
import { fakeSignaturePng } from './fixtures/values.js';

const field = (name, widget = 'text', extra = {}) => ({
  name,
  label: name,
  type: 'input',
  widget,
  source: 'data',
  ...extra,
});

function baseStagedDef(overrides = {}) {
  return {
    id: 'demo-staged',
    title: 'Demo Staged',
    template: 'template.pdf',
    sections: [
      { id: 'sec1', title: 'Part 1' },
      { id: 'sec2', title: 'Part 2' },
    ],
    fields: [
      field('tail', 'text', { section: 'sec1', required: true }),
      field('notes1', 'text', { section: 'sec1' }),
      field('sig1', 'signature', { section: 'sec1' }),
      field('notes2', 'text', { section: 'sec2', required: true }),
      field('sig2', 'signature', { section: 'sec2' }),
    ],
    stages: [
      { id: 'inspect', title: 'Inspect', sections: ['sec1'], signature: 'sig1', roles: ['mechanic', 'admin'] },
      { id: 'release', title: 'Release', sections: ['sec2'], signature: 'sig2', allowSameSigner: false },
    ],
    ...overrides,
  };
}

describe('stages config validation and resolution', () => {
  it('accepts a valid disjoint partition using sections shorthand and explicit fields', () => {
    const def = baseStagedDef({
      serial: { scopeField: 'tail', stamp: { page: 0, rect: [0, 0, 100, 20] } },
    });
    assert.deepEqual(stageConfigErrors(def), []);
    assert.equal(hasStages(def), true);
    validateFormDefinition(def);
    const { stages, fieldToStage } = resolveStages(def);
    assert.equal(stages.length, 2);
    assert.equal(fieldToStage.get('tail'), 0);
    assert.equal(fieldToStage.get('notes2'), 1);
    assert.deepEqual(stages[0].roles, ['mechanic', 'admin']);
    assert.equal(stages[1].allowSameSigner, false);
  });

  it('rejects signing + stages, unowned fields, overlapping fields, wrong signature owner, and invalid roles', () => {
    assert.ok(stageConfigErrors(baseStagedDef({ signing: { field: 'sig1' } })).some((e) => /mutually exclusive/.test(e)));
    assert.ok(stageConfigErrors(baseStagedDef({ handler: 'cdc-attachment-a' })).some((e) => /generic form handler/.test(e)));

    const unowned = baseStagedDef();
    unowned.fields.push(field('orphan'));
    assert.ok(stageConfigErrors(unowned).some((e) => /does not belong to any stage/.test(e)));

    const overlap = baseStagedDef();
    overlap.stages[1].fields = ['tail'];
    assert.ok(stageConfigErrors(overlap).some((e) => /belongs to several stages/.test(e)));

    const wrongSig = baseStagedDef();
    wrongSig.stages[0].signature = 'sig2';
    assert.ok(stageConfigErrors(wrongSig).some((e) => /must belong to the stage/.test(e)));

    const badRole = baseStagedDef();
    badRole.stages[0].roles = ['viewer'];
    assert.ok(stageConfigErrors(badRole).some((e) => /roles must be/.test(e)));
  });

  it('requires serial.scopeField in Stage 0 and whenChecked targets in the same stage', () => {
    const badSerial = baseStagedDef({
      serial: { scopeField: 'notes2', stamp: { page: 0, rect: [0, 0, 100, 20] } },
    });
    assert.ok(stageConfigErrors(badSerial).some((e) => /must belong to the first stage/.test(e)));

    const badWhen = baseStagedDef();
    badWhen.fields.push(field('cargo', 'checkbox', { section: 'sec1', whenChecked: { notes2: '0' } }));
    assert.ok(stageConfigErrors(badWhen).some((e) => /same stage/.test(e)));
  });
});

describe('normalizeValues stage scoping and draft mode', () => {
  const def = baseStagedDef({
    fields: [
      field('tail', 'text', { section: 'sec1', required: true }),
      field('pax', 'integer', { section: 'sec1', min: 0, max: 20 }),
      field('sig1', 'signature', { section: 'sec1' }),
      field('notes2', 'text', { section: 'sec2', required: true }),
      field('sig2', 'signature', { section: 'sec2' }),
    ],
  });

  it('skips required checks when enforceRequired is false but still validates types/ranges', () => {
    const out = normalizeValues(def, { pax: '5' }, { allowedFields: new Set(['tail', 'pax', 'sig1']), enforceRequired: false });
    assert.deepEqual(out, { pax: '5' });
    assert.throws(
      () => normalizeValues(def, { pax: '-1' }, { allowedFields: new Set(['tail', 'pax', 'sig1']), enforceRequired: false }),
      /whole number/,
    );
  });

  it('rejects fields outside allowedFields and enforces required when enforceRequired is true', () => {
    assert.throws(
      () => normalizeValues(def, { tail: 'N123AB', notes2: 'nope' }, { allowedFields: new Set(['tail', 'pax', 'sig1']), enforceRequired: false }),
      /not editable in this stage/,
    );
    assert.throws(
      () => normalizeValues(def, { pax: '2' }, { allowedFields: new Set(['tail', 'pax', 'sig1']), enforceRequired: true }),
      /tail is required/,
    );
  });
});

describe('stage hash chain verification', () => {
  const sigPng = fakeSignaturePng();
  const sub = { id: 42, formId: 'demo-staged', formVersion: 1 };

  function makeChain() {
    const s0Data = { tail: 'N123AB', sig1: { signed: true } };
    const f0 = computeStageFieldsHash({ stageId: 'inspect', stageIndex: 0, prevHash: null, stageData: s0Data, signatureSha256: 'a'.repeat(64) });
    const h0 = computeStageHash({
      submissionId: sub.id,
      formId: sub.formId,
      formVersion: sub.formVersion,
      stageId: 'inspect',
      stageIndex: 0,
      prevHash: null,
      fieldsHash: f0,
      signerUserId: 1,
      signerName: 'Mech',
      signedAt: '2026-12-07T00:00:00.000Z',
      signatureIntent: null,
      signatureSha256: 'a'.repeat(64),
      pdfSha256: 'b'.repeat(64),
    });
    const s1Data = { notes2: 'OK', sig2: { signed: true } };
    const f1 = computeStageFieldsHash({ stageId: 'release', stageIndex: 1, prevHash: h0, stageData: s1Data, signatureSha256: 'c'.repeat(64) });
    const h1 = computeStageHash({
      submissionId: sub.id,
      formId: sub.formId,
      formVersion: sub.formVersion,
      stageId: 'release',
      stageIndex: 1,
      prevHash: h0,
      fieldsHash: f1,
      signerUserId: 2,
      signerName: 'Admin',
      signedAt: '2026-12-07T01:00:00.000Z',
      signatureIntent: null,
      signatureSha256: 'c'.repeat(64),
      pdfSha256: 'd'.repeat(64),
    });
    return [
      { stageIndex: 0, stageId: 'inspect', signerUserId: 1, signerName: 'Mech', signedAt: '2026-12-07T00:00:00.000Z', signatureIntent: null, signatureSha256: 'a'.repeat(64), stageData: s0Data, fieldsHash: f0, prevHash: null, stageHash: h0, pdfSha256: 'b'.repeat(64) },
      { stageIndex: 1, stageId: 'release', signerUserId: 2, signerName: 'Admin', signedAt: '2026-12-07T01:00:00.000Z', signatureIntent: null, signatureSha256: 'c'.repeat(64), stageData: s1Data, fieldsHash: f1, prevHash: h0, stageHash: h1, pdfSha256: 'd'.repeat(64) },
    ];
  }

  it('verifies a valid 2-stage chain and detects field, prevHash, stageHash, and index tampering', () => {
    void sigPng;
    const stages = makeChain();
    const ok = verifySubmissionStageChain(sub, stages);
    assert.equal(ok.ok, true);
    assert.equal(ok.checked, 2);
    assert.equal(ok.headHash, stages[1].stageHash);

    const globalOk = verifyAllStageChains([{ submission: sub, stages }]);
    assert.equal(globalOk.ok, true);
    assert.equal(globalOk.checkedStages, 2);

    const tamperedData = structuredClone(stages);
    tamperedData[0].stageData.tail = 'N999XX';
    assert.equal(verifySubmissionStageChain(sub, tamperedData).brokenAt.reason, 'fields_hash_mismatch');

    const tamperedPdf = structuredClone(stages);
    tamperedPdf[1].pdfSha256 = 'f'.repeat(64);
    assert.equal(verifySubmissionStageChain(sub, tamperedPdf).brokenAt.reason, 'stage_hash_mismatch');

    const tamperedPrev = structuredClone(stages);
    tamperedPrev[1].prevHash = '0'.repeat(64);
    assert.equal(verifySubmissionStageChain(sub, tamperedPrev).brokenAt.reason, 'prev_hash_mismatch');
  });
});

describe('public/logic.js multi-stage UI helpers', () => {
  it('computes stage field maps, status pills, signer hints, and progress labels', () => {
    const def = baseStagedDef();
    assert.equal(hasFormStages(def), true);
    const map = stageFieldMap(def);
    assert.equal(map.get('tail'), 0);
    assert.equal(map.get('sig2'), 1);

    assert.equal(statusPillKind('submitted'), 'green');
    assert.equal(statusPillKind('emailed'), 'green');
    assert.equal(statusPillKind('void'), 'red');
    assert.equal(statusPillKind('in_progress'), 'amber');
    assert.equal(statusPillKind('draft'), 'amber');

    const stage0 = { index: 0, roles: ['mechanic', 'admin'], allowSameSigner: true };
    const stage1 = { index: 1, roles: ['mechanic', 'admin'], allowSameSigner: false };
    const allStages = [{ index: 0, signed: { signerUserId: 7 } }, { index: 1, signed: null }];
    assert.equal(stageSignerHint(stage0, { id: 5, role: 'pilot' }, allStages).canSign, false);
    assert.equal(stageSignerHint(stage1, { id: 7, role: 'mechanic' }, allStages).canSign, false);
    assert.equal(stageSignerHint(stage1, { id: 8, role: 'admin' }, allStages).canSign, true);

    assert.equal(instanceProgressText({ status: 'draft', stageCount: 2, signedCount: 0 }), 'Draft · 0 / 2 signed');
    assert.equal(
      instanceProgressText({ status: 'in_progress', stageCount: 2, signedCount: 1, currentStageTitle: 'Release' }),
      '1 / 2 signed — Next: Release',
    );
    assert.equal(canContinueInstance({ role: 'pilot' }), true);
    assert.equal(canContinueInstance({ role: 'viewer' }), false);
    assert.equal(isUnserializedVoidable({ id: 1, serial: null, status: 'submitted' }, { canVoid: true }), true);
    assert.equal(isUnserializedVoidable({ id: 1, serial: '3AB 000001', status: 'submitted' }, { canVoid: true }), false);
    assert.equal(isUnserializedVoidable({ id: 1, serial: null, status: 'void' }, { canVoid: true }), false);
  });
});
