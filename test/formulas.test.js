import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import {
  evaluateFormFormulas,
  expandFieldPattern,
  formatFormulaValue,
  formulaConfigErrors,
  minutesToTenths,
  parseClockMinutes,
  parseFormula,
} from '../src/forms/formulas.js';
import { loadRegistry, validateFormDefinition } from '../src/forms/registry.js';
import { evaluateFormFormulas as browserEval } from '../public/formulas.js';
import { batchBackends } from './batch/backends.js';
import { form1Values } from './fixtures/values.js';
import {
  createAuthClient,
  hexText,
  pageContent,
  seedUser,
  silentLogger,
  TEST_MFA_KEY,
} from './helpers.js';

const FORMS_DIR = new URL('../forms/', import.meta.url).pathname;

describe('formula engine: minutesToTenths, TIME_DIFF, formats, and SUM across legs', () => {
  it('implements the exact Form 1 minutes-to-tenths table for all 60 minutes and multi-hour durations', () => {
    const expectedTenths = (m) => {
      if (m <= 2) return 0;
      if (m <= 8) return 0.1;
      if (m <= 14) return 0.2;
      if (m <= 20) return 0.3;
      if (m <= 26) return 0.4;
      if (m <= 32) return 0.5;
      if (m <= 38) return 0.6;
      if (m <= 44) return 0.7;
      if (m <= 50) return 0.8;
      if (m <= 56) return 0.9;
      return 1.0;
    };
    for (let m = 0; m < 60; m++) {
      assert.equal(minutesToTenths(m), expectedTenths(m), `minute ${m}`);
      assert.equal(minutesToTenths(120 + m), Number((2 + expectedTenths(m)).toFixed(1)), `120 + ${m}`);
    }
    assert.equal(minutesToTenths(-159), -2.7);
    assert.equal(minutesToTenths(0), 0);
  });

  it('parses clock times in H:MM, HH:MM, and compact HHMM and handles midnight rollover in TIME_DIFF', () => {
    assert.equal(parseClockMinutes('8:02'), 482);
    assert.equal(parseClockMinutes('08:02'), 482);
    assert.equal(parseClockMinutes('0802', { allowCompact: true }), 482);
    assert.equal(parseClockMinutes('24:00'), 1440);
    assert.equal(parseClockMinutes('25:99'), null);
    assert.equal(parseClockMinutes(''), null);

    const def = {
      fields: [
        { name: 'out_time', type: 'input', widget: 'text' },
        { name: 'in_time', type: 'input', widget: 'text' },
        { name: 'dur_hhmm', type: 'calculated', widget: 'text', formula: 'TIME_DIFF(in_time, out_time)', format: 'hh:mm' },
        { name: 'dur_tenths', type: 'calculated', widget: 'text', formula: 'TIME_DIFF(in_time, out_time)', format: 'TENTHS' },
        { name: 'dur_dec', type: 'calculated', widget: 'text', formula: 'TIME_DIFF(in_time, out_time)', format: 'decimal', precision: 2 },
      ],
    };

    // Normal flight: 08:02 -> 10:41 = 2h 39m -> 2:39 / 2.7 tenths / 2.65 decimal
    assert.deepEqual(evaluateFormFormulas(def, { out_time: '08:02', in_time: '10:41' }), {
      dur_hhmm: '2:39',
      dur_tenths: '2.7',
      dur_dec: '2.65',
    });

    // Midnight rollover with compact HHMM: 22:30 -> 01:15 = 2h 45m -> 2:45 / 2.8 tenths / 2.75 decimal
    assert.deepEqual(evaluateFormFormulas(def, { out_time: '2230', in_time: '0115' }), {
      dur_hhmm: '2:45',
      dur_tenths: '2.8',
      dur_dec: '2.75',
    });

    // Blank operand keeps calculated fields blank
    assert.deepEqual(evaluateFormFormulas(def, { out_time: '08:02' }), {});
  });

  it('expands wildcards and numeric ranges and computes SUM, AVG, MIN, MAX, ROUND, TENTHS, HHMM, and arithmetic', () => {
    const fields = [
      { name: 'leg1_a', type: 'input' },
      { name: 'leg2_a', type: 'input' },
      { name: 'leg3_a', type: 'input' },
      { name: 'other', type: 'input' },
      { name: 'sum_wild', type: 'calculated', formula: 'SUM(leg*_a)', format: 'decimal', precision: 1 },
      { name: 'sum_range', type: 'calculated', formula: 'SUM(leg1_a..leg2_a)', format: 'decimal', precision: 1 },
      { name: 'avg_a', type: 'calculated', formula: 'AVG(leg*_a)', format: 'decimal', precision: 2 },
      { name: 'min_a', type: 'calculated', formula: 'MIN(leg*_a)', format: 'decimal', precision: 1 },
      { name: 'max_a', type: 'calculated', formula: 'MAX(leg*_a)', format: 'decimal', precision: 1 },
      { name: 'div_zero', type: 'calculated', formula: 'leg1_a / 0', format: 'decimal', precision: 1 },
      { name: 'rounded', type: 'calculated', formula: 'ROUND(0.1 + 0.2, 1)', format: 'decimal', precision: 1 },
      { name: 'as_hhmm', type: 'calculated', formula: 'HHMM(1.5)', format: 'hh:mm' },
      { name: 'as_tenths', type: 'calculated', formula: 'TENTHS(HHMM(1.5))', format: 'TENTHS' },
    ];
    assert.deepEqual(expandFieldPattern('leg*_a', fields), ['leg1_a', 'leg2_a', 'leg3_a']);
    assert.deepEqual(expandFieldPattern('leg1_a..leg3_a', fields), ['leg1_a', 'leg2_a', 'leg3_a']);

    const out = evaluateFormFormulas({ fields }, { leg1_a: '1.2', leg3_a: '2.3' });
    assert.deepEqual(out, {
      sum_wild: '3.5',
      sum_range: '1.2',
      avg_a: '1.75',
      min_a: '1.2',
      max_a: '2.3',
      rounded: '0.3',
      as_hhmm: '1:30',
      as_tenths: '1.5',
    });

    // All empty -> SUM/AVG/MIN/MAX return blank; only constant formulas evaluate
    const emptyOut = evaluateFormFormulas({ fields }, {});
    assert.equal(emptyOut.sum_wild, undefined);
    assert.equal(emptyOut.rounded, '0.3');

    // Summing hh:mm durations preserves hh:mm output when format is hh:mm
    const timeSumDef = {
      fields: [
        { name: 't1', type: 'input' },
        { name: 't2', type: 'input' },
        { name: 'total_hm', type: 'calculated', formula: 'SUM(t1, t2)', format: 'hh:mm' },
        { name: 'total_dec', type: 'calculated', formula: 'SUM(t1, t2)', format: 'decimal', precision: 2 },
      ],
    };
    assert.deepEqual(evaluateFormFormulas(timeSumDef, { t1: '1:30', t2: '2:15' }), {
      total_hm: '3:45',
      total_dec: '3.75',
    });
    assert.equal(formatFormulaValue({ kind: 'number', value: -0 }, { format: 'decimal', precision: 1 }), '0.0');
  });

  it('guarantees browser public/formulas.js and server src/forms/formulas.js parity on Form 1', () => {
    const form1 = loadRegistry(FORMS_DIR).get('tech-log-form1').def;
    const vals = form1Values();
    const serverOut = evaluateFormFormulas(form1, vals);
    const clientOut = browserEval(form1, vals);
    assert.deepEqual(clientOut, serverOut);
    assert.equal(serverOut.leg1_duty_total, '9.3');
    assert.equal(serverOut.leg1_block_total, '2.7');
    assert.equal(serverOut.leg1_flight_total, '2.5');
    assert.equal(serverOut.airframe_hours_this_page, '2.5');
    assert.equal(serverOut.airframe_hours_total, '4523.8');
    assert.equal(serverOut.aircraft_landings_this_page, '2');
    assert.equal(serverOut.aircraft_landings_total, '3112');
    assert.equal(serverOut.apu_total, '1802.4');
    assert.equal(serverOut.leg2_block_total, undefined);
  });

  it('validates formulas at boot (syntax, unknown fields, cycles, formats, and forward stage refs)', () => {
    const base = {
      id: 'formula-check',
      title: 'Formula Check',
      template: 't.pdf',
      fields: [
        { name: 'a', label: 'A', type: 'input', widget: 'text', source: 'data' },
        { name: 'b', label: 'B', type: 'calculated', widget: 'text', source: 'data', formula: 'a + 1', format: 'decimal', precision: 1 },
      ],
    };
    assert.deepEqual(formulaConfigErrors(base), []);
    assert.doesNotThrow(() => validateFormDefinition(base));
    assert.doesNotThrow(() => parseFormula('SUM(leg1_a..leg8_a) + 1'));

    // Non-calculated field with formula/format/precision
    const onInput = structuredClone(base);
    onInput.fields[0].formula = '1 + 1';
    assert.ok(formulaConfigErrors(onInput).some((e) => /only allowed on type "calculated"/.test(e)));

    // Bad format & precision
    const badFmt = structuredClone(base);
    badFmt.fields[1].format = 'currency';
    badFmt.fields[1].precision = 9;
    const fmtErrs = formulaConfigErrors(badFmt);
    assert.ok(fmtErrs.some((e) => /format must be/.test(e)));
    assert.ok(fmtErrs.some((e) => /precision must be/.test(e)));

    // Syntax error & unknown field
    const badSyntax = structuredClone(base);
    badSyntax.fields[1].formula = 'UNKNOWN_FN(a)';
    assert.ok(formulaConfigErrors(badSyntax).some((e) => /invalid formula/.test(e)));

    const unknownField = structuredClone(base);
    unknownField.fields[1].formula = 'a + missing_field';
    assert.ok(formulaConfigErrors(unknownField).some((e) => /unknown field/.test(e)));

    // Cycle detection
    const cyclic = {
      ...base,
      fields: [
        { name: 'x', label: 'X', type: 'calculated', widget: 'text', source: 'data', formula: 'y + 1' },
        { name: 'y', label: 'Y', type: 'calculated', widget: 'text', source: 'data', formula: 'x + 1' },
      ],
    };
    assert.ok(formulaConfigErrors(cyclic).some((e) => /cycle/.test(e)));

    // Forward stage reference
    const stagedForward = {
      id: 'staged-formula',
      title: 'Staged Formula',
      template: 't.pdf',
      fields: [
        { name: 'c0', label: 'C0', type: 'calculated', widget: 'text', source: 'data', formula: 's1_in + 1' },
        { name: 'sig0', label: 'Sig0', type: 'input', widget: 'signature', source: 'data' },
        { name: 's1_in', label: 'S1', type: 'input', widget: 'text', source: 'data' },
        { name: 'sig1', label: 'Sig1', type: 'input', widget: 'signature', source: 'data' },
      ],
      stages: [
        { id: 's0', fields: ['c0', 'sig0'], signature: 'sig0' },
        { id: 's1', fields: ['s1_in', 'sig1'], signature: 'sig1' },
      ],
    };
    assert.ok(formulaConfigErrors(stagedForward).some((e) => /later-stage/.test(e)));
  });
});

for (const backend of batchBackends()) {
  describe(`Calculated fields HTTP end-to-end on Form 1 (${backend.name})`, () => {
    let store;
    let repo;
    let server;
    let base;
    let outDir;
    let pilotC;

    before(async () => {
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-formulas-out-'));
      const registry = loadRegistry(FORMS_DIR);
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      await repo.configureSerialScope({ scope: 'N123AB', prefix: '3AB ', padding: 6, startNumber: 1 });
      const config = { ...loadConfig({ DRY_RUN: '1', MFA_KEY: TEST_MFA_KEY }), outDir };
      const pilot = await seedUser(repo, {
        email: 'formula-pilot@example.com',
        displayName: 'A. Testpilot',
        role: 'pilot',
        password: 'pilot-long-passphrase',
        pin: '5678',
      });
      server = createServer({ config, registry, repo, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;
      pilotC = createAuthClient(base);
      assert.equal((await pilotC.login(pilot.email, 'pilot-long-passphrase')).status, 200);
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      rmSync(outDir, { recursive: true, force: true });
    });

    it('computes totals on /render and /submit, persists them, and rejects client-submitted calculated fields', async () => {
      // Reject client overriding calculated field
      const rejectedSubmit = await pilotC.post('/api/forms/tech-log-form1/submit', {
        values: { ...form1Values(), leg1_block_total: '9.9' },
        pin: '5678',
        intentConfirmed: true,
      });
      assert.equal(rejectedSubmit.status, 400);

      // Preview renders calculated totals
      const renderRes = await pilotC.post('/api/forms/tech-log-form1/render', { values: form1Values() });
      assert.equal(renderRes.status, 200);
      const previewContent = await pageContent(Buffer.from(await renderRes.arrayBuffer()));
      for (const expected of ['9.3', '2.7', '2.5', '4523.8', '3112', '1802.4']) {
        assert.ok(previewContent.includes(hexText(expected)), `preview missing ${expected}`);
      }

      // Submit computes, renders, and persists calculated totals
      const submitRes = await pilotC.post('/api/forms/tech-log-form1/submit', {
        values: form1Values(),
        pin: '5678',
        intentConfirmed: true,
      });
      assert.equal(submitRes.status, 200);
      const submitted = await submitRes.json();
      const sub = await repo.getSubmission(submitted.submissionId);
      assert.equal(sub.data.leg1_duty_total, '9.3');
      assert.equal(sub.data.leg1_block_total, '2.7');
      assert.equal(sub.data.leg1_flight_total, '2.5');
      assert.equal(sub.data.airframe_hours_this_page, '2.5');
      assert.equal(sub.data.airframe_hours_total, '4523.8');
      assert.equal(sub.data.aircraft_landings_this_page, '2');
      assert.equal(sub.data.aircraft_landings_total, '3112');
      assert.equal(sub.data.apu_total, '1802.4');
    });

    it('computes totals on draft save and stage sign on /instances and rejects client calculated input', async () => {
      const draftRes = await pilotC.post('/api/forms/tech-log-form1/instances', {
        values: {
          tail: 'N123AB',
          airframe_hours_to_date: '100.0',
          leg1_hobbs_out: '100.0',
          leg1_hobbs_in: '101.5',
          leg2_hobbs_out: '4523.8',
          leg2_hobbs_in: '4525.3',
          leg1_block_out: '23:00',
          leg1_block_in: '01:15',
        },
      });
      assert.equal(draftRes.status, 201);
      const draft = await draftRes.json();
      assert.equal(draft.instance.data.leg1_flight_total, '1.5');
      assert.equal(draft.instance.data.leg2_flight_total, '1.5');
      assert.equal(draft.instance.data.airframe_hours_this_page, '3.0');
      assert.equal(draft.instance.data.airframe_hours_total, '103.0');
      assert.equal(draft.instance.data.leg1_block_total, '2.3');

      const badPatch = await pilotC.patch(`/api/forms/tech-log-form1/instances/${draft.instance.id}`, {
        values: { airframe_hours_total: '999.9' },
      });
      assert.equal(badPatch.status, 400);
      assert.equal((await badPatch.json()).code, 'calculated_field');

      const signRes = await pilotC.post(`/api/forms/tech-log-form1/instances/${draft.instance.id}/stages/sign/sign`, {
        values: form1Values(),
        pin: '5678',
        intentConfirmed: true,
      });
      assert.equal(signRes.status, 200);
      const signed = await signRes.json();
      assert.equal(signed.instance.data.leg1_block_total, '2.7');
      assert.equal(signed.instance.data.airframe_hours_this_page, '4.0');
      assert.equal(signed.instance.data.airframe_hours_total, '4525.3');
    });
  });
}
