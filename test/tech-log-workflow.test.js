import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry, validateFormDefinition } from '../src/forms/registry.js';
import { validateTechLogForm1 } from '../public/tech-log-validation.js';
import { MAX_CREW_ENTRIES, MAX_CREW_NAME_LENGTH, validateCrewListInput } from '../public/configure/configure-logic.js';
import { buildHistoryQuery, formatKpiSummary, formatLegCrew, formatLegTimes, formatRouteSummary } from '../public/logbook/logbook-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

const releaseValues = (over = {}) => ({
  tail: 'N123AB',
  flight_date: '2026-11-03',
  regulation: '135',
  origin: 'KTEB',
  destination: 'KPBI',
  pic: 'A. Testpilot',
  discrepancies_reviewed: true,
  mel_reviewed: true,
  weather_notams_reviewed: true,
  weight_balance_verified: true,
  fuel_on_board: '11500',
  accept_signature: fakeSignaturePng(),
  accept_date: '2026-11-03',
  ...over,
});

describe('Tech Log Form 1 workflow unit checks (schema, cross-field validation, UI helpers)', () => {
  it('validates carryForward and pickList schema on form definitions', () => {
    const f1 = registry.get('tech-log-form1').def;
    assert.equal(f1.hooks, 'tech-log-form1');
    assert.deepEqual(f1.carryForward, {
      scopeField: 'tail',
      fields: {
        airframe_hours_to_date: 'airframe_hours_total',
        aircraft_landings_to_date: 'aircraft_landings_total',
        apu_to_date: 'apu_total',
      },
    });
    assert.equal(f1.fields.find((f) => f.name === 'tail').pickList, 'tails');
    assert.equal(f1.fields.find((f) => f.name === 'leg1_pic').pickList, 'crew');
    assert.equal(f1.fields.find((f) => f.name === 'leg1_sic').pickList, 'crew');

    const base = {
      id: 'cf-test',
      title: 'CF Test',
      template: 't.pdf',
      fields: [
        { name: 'tail', label: 'Tail', type: 'input', widget: 'text', source: 'data', pickList: 'tails' },
        { name: 'hours_in', label: 'In', type: 'input', widget: 'text', source: 'data' },
        { name: 'hours_tot', label: 'Tot', type: 'calculated', widget: 'text', source: 'data', formula: 'hours_in' },
      ],
    };
    assert.doesNotThrow(() =>
      validateFormDefinition({ ...base, carryForward: { scopeField: 'tail', fields: { hours_in: 'hours_tot' } } }),
    );
    assert.throws(
      () => validateFormDefinition({ ...base, carryForward: { scopeField: 'missing', fields: { hours_in: 'hours_tot' } } }),
      /carryForward\.scopeField/,
    );
    assert.throws(
      () => validateFormDefinition({ ...base, carryForward: { scopeField: 'tail', fields: { hours_tot: 'hours_in' } } }),
      /must name an existing input field/,
    );
    assert.throws(
      () => validateFormDefinition({ ...base, carryForward: { scopeField: 'tail', fields: { hours_in: 'nope' } } }),
      /is not a field/,
    );
    assert.throws(
      () =>
        validateFormDefinition({
          ...base,
          fields: [
            ...base.fields,
            { name: 'bad_pl', label: 'Bad', type: 'input', widget: 'integer', source: 'data', pickList: 'crew' },
          ],
        }),
      /pickList is only allowed on input text fields/,
    );
    assert.throws(
      () =>
        validateFormDefinition({
          ...base,
          fields: [
            ...base.fields,
            { name: 'bad_src', label: 'Bad', type: 'input', widget: 'text', source: 'data', pickList: 'airports' },
          ],
        }),
      /pickList must be one of crew, tails/,
    );
  });

  it('validates Tech Log Form 1 cross-field rules cleanly (pass & fail cases)', () => {
    const valid = validateTechLogForm1(form1Values());
    assert.equal(valid.ok, true, valid.errors.join('; '));
    assert.deepEqual(valid.errors, []);

    const assertInvalid = (patch, expectedField, expectedRegex) => {
      const res = validateTechLogForm1({ ...form1Values(), ...patch });
      assert.equal(res.ok, false, `expected failure for ${JSON.stringify(patch)}`);
      assert.ok(res.errors.some((e) => expectedRegex.test(e)), `missing ${expectedRegex} in ${res.errors.join('; ')}`);
      if (expectedField) {
        assert.ok(
          res.issues.some((i) => i.fields.includes(expectedField)),
          `expected field ${expectedField} in ${JSON.stringify(res.issues)}`,
        );
      }
    };

    // Header counters
    assertInvalid({ airframe_hours_to_date: '-1.5' }, 'airframe_hours_to_date', /Airframe Hours - To Date/);
    assertInvalid({ aircraft_landings_to_date: '3.5' }, 'aircraft_landings_to_date', /Landings - To Date/);
    assertInvalid({ apu_this_page: '-0.1' }, 'apu_this_page', /APU - This Page/);

    // VOR check bearing error limits (14 CFR 91.171)
    assert.equal(validateTechLogForm1({ ...form1Values(), vor_check_type: 'VOT', vor_brg_error_1: '+4°' }).ok, true);
    assert.equal(validateTechLogForm1({ ...form1Values(), vor_check_type: 'AIRBORNE', vor_brg_error_1: '-6' }).ok, true);
    assertInvalid({ vor_check_type: 'VOT', vor_brg_error_1: '5°' }, 'vor_brg_error_1', /±4°/);
    assertInvalid({ vor_check_type: 'AIRBORNE', vor_brg_error_2: '-7' }, 'vor_brg_error_2', /±6°/);

    // Duty / Block paired & format checks
    assertInvalid({ leg1_duty_stop: '' }, 'leg1_duty_stop', /Duty Stop is required/);
    assertInvalid({ leg1_duty_start: '99:99' }, 'leg1_duty_start', /Duty Start must be a valid time/);
    assertInvalid({ leg1_block_in: '' }, 'leg1_block_in', /Block IN is required/);
    assertInvalid({ leg1_block_out: 'bad' }, 'leg1_block_out', /Block OUT must be a valid time/);

    // Hobbs IN >= Hobbs OUT and Flight <= Block (+0.1)
    assertInvalid({ leg1_hobbs_in: '4520.0' }, 'leg1_hobbs_in', /cannot be less than Hobbs OUT/);
    assertInvalid({ leg1_hobbs_out: '4520.0', leg1_hobbs_in: '4523.5' }, 'leg1_hobbs_in', /cannot exceed Total Block/);

    // Night / IFR <= flight/block
    assertInvalid({ leg1_night_hours: '3.5' }, 'leg1_night_hours', /Night Hours.*cannot exceed/);
    assertInvalid({ leg1_ifr_hours: '-0.2' }, 'leg1_ifr_hours', /IFR Hours must be a non-negative/);

    // Origin / Destination paired
    assertInvalid({ leg2_origin: 'KPBI', leg2_destination: '' }, 'leg2_destination', /Destination is required/);
    assertInvalid({ leg2_origin: '', leg2_destination: 'KTEB' }, 'leg2_origin', /Origin is required/);

    // Crew PIC/SIC rules
    assertInvalid({ leg1_sic: 'a. testpilot' }, 'leg1_sic', /cannot be the same crew member/);
    assertInvalid({ leg1_pf: 'S', leg1_sic: '' }, 'leg1_sic', /SIC is required when Pilot Flying is S/);

    // Takeoff / Landing totals match
    assertInvalid({ leg1_takeoffs_day: '2' }, 'leg1_takeoffs_day', /Total takeoffs.*must equal total landings/);
    assertInvalid({ leg1_landings_day: '1.5' }, 'leg1_landings_day', /non-negative whole number/);

    // Fuel & Weight/Balance
    assertInvalid({ leg1_fuel_used: '-10' }, 'leg1_fuel_used', /Fuel Used must be a non-negative/);
    assertInvalid({ leg1_togw: '48000', leg1_matogw: '47600' }, 'leg1_togw', /TOGW.*cannot exceed MATOGW/);
    assertInvalid({ leg1_computed_cg: '18.5' }, 'leg1_computed_cg', /forward of FWD limit/);
    assertInvalid({ leg1_computed_cg: '36.1' }, 'leg1_computed_cg', /aft of AFT limit/);
    assertInvalid({ leg1_cg_fwd: '36.0', leg1_cg_aft: '35.0' }, 'leg1_cg_fwd', /FWD.*cannot exceed.*AFT/);

    // Cross-leg Hobbs monotonicity
    assertInvalid(
      { leg2_hobbs_out: '4523.5', leg2_hobbs_in: '4524.5' },
      'leg2_hobbs_out',
      /Leg 2: Hobbs OUT.*cannot be less than Leg 1 Hobbs IN/,
    );
    // Monotonic leg 2 passes
    assert.equal(
      validateTechLogForm1({ ...form1Values(), leg2_hobbs_out: '4523.8', leg2_hobbs_in: '4525.0' }).ok,
      true,
    );
  });

  it('validates Crew Roster settings and Logbook UI pure helpers', () => {
    const ok = validateCrewListInput({
      entriesText: ' A. Testpilot \n\nB. Samplecopilot\na. testpilot\nC. Captain ',
      includeActiveUsers: false,
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.value, { entries: ['A. Testpilot', 'B. Samplecopilot', 'C. Captain'], includeActiveUsers: false });

    const tooLong = validateCrewListInput({ entriesText: 'x'.repeat(MAX_CREW_NAME_LENGTH + 1) });
    assert.equal(tooLong.ok, false);
    assert.match(tooLong.message, /exceeds/);

    const tooMany = validateCrewListInput({
      entriesText: Array.from({ length: MAX_CREW_ENTRIES + 1 }, (_, i) => `Pilot ${i + 1}`).join('\n'),
    });
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.message, /limited to 200/);

    assert.equal(buildHistoryQuery({ from: '2026-11-01', to: '2026-11-30', includeVoid: true, order: 'asc' }), '?from=2026-11-01&to=2026-11-30&includeVoid=1&order=asc');
    assert.equal(buildHistoryQuery({}), '');

    assert.equal(formatRouteSummary([{ origin: 'KTEB', destination: 'KPBI' }, { origin: 'KPBI', destination: 'KMIA' }]), 'KTEB → KPBI → KMIA');
    assert.equal(formatRouteSummary([{ origin: 'KTEB', destination: 'KPBI' }, { origin: 'KFRG', destination: 'KBOS' }]), 'KTEB→KPBI · KFRG→KBOS');
    assert.equal(formatRouteSummary([]), '—');

    assert.equal(formatLegCrew({ pic: 'A. Testpilot', sic: 'B. Samplecopilot', pf: 'P' }), 'A. Testpilot / B. Samplecopilot (P)');
    assert.equal(formatLegTimes({ blockOut: '08:02', blockIn: '10:41', blockTotal: '2.7', flightTotal: '2.5' }), '08:02–10:41 (2.7 blk / 2.5 flt)');

    const kpi = formatKpiSummary({
      airframeHoursTotal: '4523.8',
      aircraftLandingsTotal: '3112',
      apuTotal: '1802.4',
      vorDueDate: '2026-11-19',
      latestSerial: '3AB 000001',
      pageCount: 2,
      totalLegs: 3,
      openDraftCount: 1,
      voidCount: 0,
    });
    assert.equal(kpi.airframeHours, '4523.8');
    assert.equal(kpi.counts, '2 signed · 3 legs · 1 draft · 0 void');
  });

  it('hardens /logbook/, /configure/ crew controls, and /fill.html workflow bindings', async () => {
    const [logHtml, logJs, cfgHtml, cfgJs, fillHtml, fillJs, navJs] = await Promise.all([
      readFile(new URL('../public/logbook/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/logbook/logbook.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/configure/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/configure/configure.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/fill.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/fill.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/nav.js', import.meta.url), 'utf8'),
    ]);

    assert.match(navJs, /id:\s*'logbook'[^}]*href:\s*'\/logbook\/'/);
    assert.doesNotMatch(logHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
    assert.match(logHtml, /<script type="module" src="\/logbook\/logbook\.js"><\/script>/);
    assert.doesNotMatch(logJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.ok(logJs.indexOf("$('historyFilterForm').addEventListener('submit'") < logJs.indexOf('void init();'));

    assert.match(cfgHtml, /<textarea[^>]*id="crewEntries"[^>]*\bdisabled\b/);
    assert.match(cfgHtml, /<input[^>]*id="crewIncludeUsers"[^>]*\bdisabled\b/);
    assert.match(cfgHtml, /<button[^>]*id="saveCrewListBtn"[^>]*\bdisabled\b/);
    assert.match(cfgHtml, /id="crewListMsg"[^>]*\baria-live="assertive"/);
    assert.ok(cfgJs.indexOf("$('crewListForm').addEventListener('submit'") < cfgJs.indexOf('void init();'));

    assert.match(fillHtml, /id="carryForwardBanner"/);
    assert.match(fillJs, /validateTechLogForm1/);
    assert.match(fillJs, /\/api\/pick-lists/);
    assert.match(fillJs, /carry-forward\?tail=/);
  });
});

for (const backend of batchBackends()) {
  describe(`Tech Log Form 1 E2E workflow [${backend.name}]`, () => {
    let store;
    let repo;
    let server;
    let base;
    let outDir;
    let adminMfa;
    let adminC;
    let pilotC;
    let viewerC;
    let ipCounter = 1;
    const nextIp = () => ({ 'X-Forwarded-For': `10.99.0.${ipCounter++}` });

    before(async () => {
      store = backend.create();
      repo = await store.open();
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-tl-'));
      const config = { ...loadConfig({ MFA_KEY: TEST_MFA_KEY }), outDir };
      for (const f of registry.list()) await repo.upsertForm(f);
      adminMfa = await seedMfaAdmin(repo, {
        email: 'admin@example.com',
        displayName: 'Chief Pilot',
        password: 'admin-long-passphrase',
        pin: '1111',
      });
      await seedUser(repo, { email: 'pilot@example.com', displayName: 'A. Testpilot', role: 'pilot', pin: '5678' });
      await seedUser(repo, { email: 'mech@example.com', displayName: 'R. Wrench', role: 'mechanic', pin: '2468' });
      await seedUser(repo, { email: 'viewer@example.com', displayName: 'Records Viewer', role: 'viewer' });

      server = createServer({ config, registry, repo, logger: silentLogger });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${server.address().port}`;

      adminC = createAuthClient(base);
      await loginAdminWithMfa(adminC, adminMfa.email, 'admin-long-passphrase', adminMfa.mfaSecret);

      pilotC = createAuthClient(base);
      assert.equal((await pilotC.login('pilot@example.com', 'long-test-passphrase')).status, 200);

      viewerC = createAuthClient(base);
      assert.equal((await viewerC.login('viewer@example.com', 'long-test-passphrase')).status, 200);
    });

    after(async () => {
      await new Promise((r) => server.close(r));
      await repo.close();
      await store.dispose();
      rmSync(outDir, { recursive: true, force: true });
    });

    it('supports carry-forward per tail, draft auto-fill, explicit override, void fallback, validation gates, crew pick lists, and logbook history', async () => {
      // 1. Pre-existing carry-forward for N123AB is empty before any signed page
      const cfEmpty = await (await pilotC.get('/api/forms/tech-log-form1/carry-forward?tail=N123AB')).json();
      assert.equal(cfEmpty.found, false);
      assert.deepEqual(cfEmpty.values, {});

      // 2. Unsigned drafts and partial renders do NOT trigger validation errors and do NOT pollute carry-forward
      const badInputs = {
        tail: 'N123AB',
        leg1_origin: 'KTEB',
        leg1_hobbs_out: '500.0',
        leg1_hobbs_in: '490.0', // invalid on sign, allowed in WIP draft
      };
      const badDraftRes = await pilotC.post('/api/forms/tech-log-form1/instances', {
        values: badInputs,
      });
      assert.equal(badDraftRes.status, 201);
      const badDraft = await badDraftRes.json();
      const partialPreview = await pilotC.post(`/api/forms/tech-log-form1/instances/${badDraft.instance.id}/render`, {
        values: badInputs,
      });
      assert.equal(partialPreview.status, 200);

      // Trying to sign the invalid draft fails with 400 and burns NO serial
      const badDraftSign = await pilotC.post(`/api/forms/tech-log-form1/instances/${badDraft.instance.id}/stages/sign/sign`, {
        values: {
          ...badInputs,
          return_signature: fakeSignaturePng(),
        },
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(badDraftSign.status, 400);
      assert.match((await badDraftSign.json()).error, /Destination is required|cannot be less than Hobbs OUT/);
      assert.equal((await repo.listSerials({ scope: 'N123AB' })).length, 0);
      // Discard the test draft so it doesn't clutter open drafts unnecessarily
      assert.equal((await pilotC.post(`/api/forms/tech-log-form1/instances/${badDraft.instance.id}/discard`, {})).status, 200);

      // Direct /submit also rejects invalid cross-field payload without burning a serial
      const badSubmit = await pilotC.post('/api/forms/tech-log-form1/submit', {
        values: { ...form1Values(), leg1_pic: 'A. Testpilot', leg1_sic: 'a. testpilot' },
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(badSubmit.status, 400);
      assert.match((await badSubmit.json()).error, /cannot be the same crew member/);
      assert.equal((await repo.listSerials({ scope: 'N123AB' })).length, 0);

      // 3. Sign Page 1 for N123AB (+ linked Aircraft Release)
      const p1Res = await pilotC.post('/api/forms/tech-log-form1/submit', {
        values: form1Values({ tail: 'N123AB' }),
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(p1Res.status, 200);
      const p1 = await p1Res.json();
      assert.equal(p1.serial, '3AB 000001');

      const relRes = await pilotC.post('/api/forms/aircraft-release/submit', {
        parentSubmissionId: p1.submissionId,
        values: releaseValues({ tail: 'N123AB' }),
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(relRes.status, 200);

      // Carry-forward now finds Page 1's totals (4523.8 / 3112 / 1802.4)
      const cfAfter1 = await (await pilotC.get('/api/forms/tech-log-form1/carry-forward?tail=n123ab')).json();
      assert.equal(cfAfter1.found, true);
      assert.equal(cfAfter1.tail, 'N123AB');
      assert.equal(cfAfter1.source.submissionId, p1.submissionId);
      assert.equal(cfAfter1.source.serial, '3AB 000001');
      assert.deepEqual(cfAfter1.values, {
        airframe_hours_to_date: '4523.8',
        aircraft_landings_to_date: '3112',
        apu_to_date: '1802.4',
      });

      // 4. Create Page 2 draft with just tail + leg 1 -> To Date values auto-populated & page totals computed!
      const p2Inputs = {
        tail: 'N123AB',
        apu_this_page: '1.1',
        leg1_date: '2026-11-04',
        leg1_origin: 'KPBI',
        leg1_destination: 'KTEB',
        leg1_block_out: '09:00',
        leg1_block_in: '11:30',
        leg1_hobbs_out: '4523.8',
        leg1_hobbs_in: '4526.0',
        leg1_takeoffs_day: '1',
        leg1_landings_day: '1',
        leg1_pic: 'A. Testpilot',
      };
      const p2DraftRes = await pilotC.post('/api/forms/tech-log-form1/instances', {
        values: p2Inputs,
      });
      assert.equal(p2DraftRes.status, 201);
      const p2Draft = await p2DraftRes.json();
      assert.equal(p2Draft.instance.data.airframe_hours_to_date, '4523.8');
      assert.equal(p2Draft.instance.data.airframe_hours_this_page, '2.2');
      assert.equal(p2Draft.instance.data.airframe_hours_total, '4526.0');
      assert.equal(p2Draft.instance.data.aircraft_landings_to_date, '3112');
      assert.equal(p2Draft.instance.data.aircraft_landings_total, '3113');
      assert.equal(p2Draft.instance.data.apu_to_date, '1802.4');
      assert.equal(p2Draft.instance.data.apu_total, '1803.5');

      // Explicit caller To Date override is never overwritten on draft create
      const overrideDraftRes = await pilotC.post('/api/forms/tech-log-form1/instances', {
        values: { tail: 'N123AB', airframe_hours_to_date: '4600.0' },
      });
      assert.equal(overrideDraftRes.status, 201);
      const overrideDraft = await overrideDraftRes.json();
      assert.equal(overrideDraft.instance.data.airframe_hours_to_date, '4600.0');
      assert.equal(overrideDraft.instance.data.aircraft_landings_to_date, '3112');
      assert.equal((await pilotC.post(`/api/forms/tech-log-form1/instances/${overrideDraft.instance.id}/discard`, {})).status, 200);

      // Sign Page 2 -> 3AB 000002 (saved To Date values on the draft are preserved automatically)
      const p2SignRes = await pilotC.post(`/api/forms/tech-log-form1/instances/${p2Draft.instance.id}/stages/sign/sign`, {
        values: { ...p2Inputs, return_signature: fakeSignaturePng(), return_date: '2026-11-04' },
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(p2SignRes.status, 200);
      const p2Sign = await p2SignRes.json();
      assert.equal(p2Sign.serial, '3AB 000002');

      const cfAfter2 = await (await pilotC.get('/api/forms/tech-log-form1/carry-forward?tail=N123AB')).json();
      assert.equal(cfAfter2.source.serial, '3AB 000002');
      assert.equal(cfAfter2.values.airframe_hours_to_date, '4526.0');
      assert.equal(cfAfter2.values.aircraft_landings_to_date, '3113');
      assert.equal(cfAfter2.values.apu_to_date, '1803.5');

      // 5. Sign Page 3 (spoiler page), then void it -> carry-forward & logbook revert cleanly to Page 2
      const p3Res = await pilotC.post('/api/forms/tech-log-form1/submit', {
        values: {
          tail: 'N123AB',
          airframe_hours_to_date: '4526.0',
          aircraft_landings_to_date: '3113',
          apu_to_date: '1803.5',
          leg1_origin: 'KTEB',
          leg1_destination: 'KBOS',
          leg1_hobbs_out: '4526.0',
          leg1_hobbs_in: '4527.0',
          return_signature: fakeSignaturePng(),
        },
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(p3Res.status, 200);
      const p3 = await p3Res.json();
      assert.equal(p3.serial, '3AB 000003');

      const voidRes = await adminC.post('/api/admin/serials/void', {
        scope: 'N123AB',
        number: 3,
        reason: 'Test spoiled page',
      });
      assert.equal(voidRes.status, 200);

      const cfAfterVoid = await (await pilotC.get('/api/forms/tech-log-form1/carry-forward?tail=N123AB')).json();
      assert.equal(cfAfterVoid.source.submissionId, p2Sign.submissionId);
      assert.equal(cfAfterVoid.source.serial, '3AB 000002');
      assert.equal(cfAfterVoid.values.airframe_hours_to_date, '4526.0');

      // 6. Crew & Tail Pick Lists + MFA guard on PUT /api/admin/org-settings/crew
      const pilotSetCrew = await pilotC.put('/api/admin/org-settings/crew', { entries: ['Hacker'], includeActiveUsers: true });
      assert.equal(pilotSetCrew.status, 403);

      const initialPickLists = await (await pilotC.get('/api/pick-lists')).json();
      assert.ok(initialPickLists.crew.includes('A. Testpilot'));
      assert.ok(initialPickLists.crew.includes('Chief Pilot'));
      assert.ok(!initialPickLists.crew.includes('R. Wrench')); // mechanic not included by default
      assert.ok(initialPickLists.tails.includes('N123AB'));

      const saveCrewRes = await adminC.put('/api/admin/org-settings/crew', {
        entries: ['B. Samplecopilot', 'A. Testpilot', 'a. testpilot', 'C. Captain'],
        includeActiveUsers: true,
      });
      assert.equal(saveCrewRes.status, 200);
      const saveCrewBody = await saveCrewRes.json();
      assert.deepEqual(saveCrewBody.crew.entries, ['B. Samplecopilot', 'A. Testpilot', 'C. Captain']);
      assert.ok(saveCrewBody.crew.effectiveCrew.includes('Chief Pilot'));

      const updatedPickLists = await (await pilotC.get('/api/pick-lists')).json();
      assert.deepEqual(
        updatedPickLists.crew.filter((x) => x.toLowerCase() === 'a. testpilot'),
        ['A. Testpilot'],
      );
      assert.ok(updatedPickLists.crew.includes('B. Samplecopilot'));
      assert.ok(updatedPickLists.crew.includes('C. Captain'));

      // Pre-configure another tail scope so it appears in tails pick list & fleet summary
      await repo.configureSerialScope({ scope: 'N999ZZ', prefix: '9ZZ ', padding: 6, startNumber: 1 });
      const tailsRes = await (await viewerC.get('/api/tech-log/tails')).json();
      const n123Summary = tailsRes.tails.find((t) => t.tail === 'N123AB');
      const n999Summary = tailsRes.tails.find((t) => t.tail === 'N999ZZ');
      assert.ok(n123Summary);
      assert.ok(n999Summary);
      assert.equal(n123Summary.pageCount, 2);
      assert.equal(n123Summary.voidCount, 1);
      assert.equal(n123Summary.totalLegs, 3); // 2 legs on p1 + 1 leg on p2
      assert.equal(n123Summary.latestSerial, '3AB 000002');
      assert.equal(n123Summary.airframeHoursTotal, '4526.0');
      assert.equal(n123Summary.aircraftLandingsTotal, '3113');
      assert.equal(n123Summary.apuTotal, '1803.5');

      // 7. Per-tail logbook history (default hides void, includeVoid=1 reveals void, ascending order works)
      const histDefault = await (await viewerC.get('/api/tech-log/tails/N123AB/history')).json();
      assert.equal(histDefault.tail, 'N123AB');
      assert.equal(histDefault.totalMatching, 2);
      assert.deepEqual(
        histDefault.pages.map((p) => p.serial),
        ['3AB 000002', '3AB 000001'],
      );
      // Linked Aircraft Release is surfaced on Page 1
      const histP1 = histDefault.pages.find((p) => p.serial === '3AB 000001');
      assert.equal(histP1.legCount, 2);
      assert.equal(histP1.legs[0].origin, 'KTEB');
      assert.equal(histP1.legs[0].destination, 'KPBI');
      assert.ok(histP1.linkedRelease);
      assert.equal(histP1.linkedRelease.formId, 'aircraft-release');
      assert.equal(histP1.linkedRelease.serial, '3AB 000001');

      const histWithVoidAsc = await (await viewerC.get('/api/tech-log/tails/n123ab/history?includeVoid=1&order=asc')).json();
      assert.equal(histWithVoidAsc.totalMatching, 3);
      assert.deepEqual(
        histWithVoidAsc.pages.map((p) => p.serial),
        ['3AB 000001', '3AB 000002', '3AB 000003'],
      );
      assert.equal(histWithVoidAsc.pages[2].status, 'void');
      assert.equal(histWithVoidAsc.pages[2].voidReason, 'Test spoiled page');

      // Audit chain integrity intact
      assert.equal((await repo.verifyAuditChain()).ok, true);
      const audits = await repo.listAudit({ entityType: 'setting', limit: 20 });
      assert.ok(audits.some((a) => a.action === 'settings.crew_list'));
    });
  });
}
