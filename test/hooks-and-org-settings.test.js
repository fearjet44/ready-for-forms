import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PDFDocument } from 'pdf-lib';
import { validateFormDefinition } from '../src/forms/registry.js';
import genericHandler from '../src/forms/generic.js';
import { registerFormHooks, runComputeStage, unregisterFormHooks } from '../src/forms/hooks/index.js';
import {
  calendarDateForInstant,
  computeMelSchedule,
  computeStage,
  validateStage,
} from '../src/forms/hooks/mx-discrepancy-mel.js';
import {
  getOrgMaintenanceSettings,
  getOrgStageRoleOverrides,
  updateOrgMaintenanceSettings,
  updateOrgStageRoleOverrides,
} from '../src/forms/org-settings.js';
import { resolveStages } from '../src/forms/stages.js';
import { createDraft, instanceDetail, signStage, updateDraft } from '../src/forms/stages-service.js';
import { createRepository } from '../src/storage/index.js';
import { melOverdueBannerText } from '../public/logic.js';
import { validateMelCalendarInput, validateStageRolesInput } from '../public/configure/configure-logic.js';
import { fakeSignaturePng } from './fixtures/values.js';

const field = (name, widget = 'text', extra = {}) => ({
  name,
  label: name,
  type: 'input',
  widget,
  source: 'data',
  ...extra,
});

describe('hooks boot validation, calculated-field guards, and MX-101 MEL math', () => {
  it('rejects unknown hooks ids at boot and accepts registered hooks', () => {
    const base = {
      id: 'hook-test',
      title: 'Hook Test',
      template: 'template.pdf',
      fields: [field('a'), field('sig', 'signature')],
      stages: [{ id: 's0', fields: ['a', 'sig'], signature: 'sig' }],
    };
    assert.throws(() => validateFormDefinition({ ...base, hooks: 'no-such-hook' }), /Unknown form hooks "no-such-hook"/);
    assert.doesNotThrow(() => validateFormDefinition({ ...base, hooks: 'mx-discrepancy-mel' }));
  });

  it('rejects hooks that return non-calculated or other-stage fields (500) and users submitting calculated fields (400)', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([200, 200]);
    const templateBytes = Buffer.from(await doc.save());

    registerFormHooks('bad-non-calc', {
      computeStage: () => ({ plainInput: 'hacked' }),
    });
    registerFormHooks('bad-other-stage', {
      computeStage: () => ({ otherCalc: 'wrong-stage' }),
    });
    try {
      const makeForm = (hooksId) => {
        const def = {
          id: 'guard-test',
          title: 'Guard Test',
          template: 'template.pdf',
          hooks: hooksId,
          fields: [
            field('plainInput', 'text'),
            field('activeCalc', 'text', { type: 'calculated' }),
            field('sig0', 'signature'),
            field('otherCalc', 'text', { type: 'calculated' }),
            field('sig1', 'signature'),
          ],
          stages: [
            { id: 's0', fields: ['plainInput', 'activeCalc', 'sig0'], signature: 'sig0' },
            { id: 's1', fields: ['otherCalc', 'sig1'], signature: 'sig1' },
          ],
        };
        validateFormDefinition(def);
        return {
          def,
          templateBytes,
          templateSha256: '0'.repeat(64),
          handler: genericHandler,
          fieldsByName: new Map(def.fields.map((f) => [f.name, f])),
        };
      };

      const nonCalcForm = makeForm('bad-non-calc');
      const stage0 = resolveStages(nonCalcForm.def).stages[0];
      assert.throws(
        () => runComputeStage({ form: nonCalcForm, stage: stage0, values: {} }),
        (e) => e.status === 500 && /non-calculated field "plainInput"/.test(e.message),
      );

      const otherStageForm = makeForm('bad-other-stage');
      assert.throws(
        () => runComputeStage({ form: otherStageForm, stage: stage0, values: {} }),
        (e) => e.status === 500 && /not owned by stage "s0"/.test(e.message),
      );

      const repo = await createRepository({ dbPath: ':memory:' });
      await repo.migrate();
      const cleanDef = { ...nonCalcForm.def, hooks: undefined };
      const cleanForm = { ...nonCalcForm, def: cleanDef };
      await repo.upsertForm({ id: cleanDef.id, title: cleanDef.title, version: 1, templateSha256: '0'.repeat(64) });
      await assert.rejects(
        () => createDraft({ form: cleanForm, body: { values: { activeCalc: 'spoof' } }, repo }),
        (e) => e.status === 400 && e.code === 'calculated_field',
      );
      const { instance } = await createDraft({ form: cleanForm, body: { values: { plainInput: 'ok' } }, repo });
      await assert.rejects(
        () => updateDraft({ form: cleanForm, instanceId: instance.id, body: { values: { activeCalc: 'spoof' } }, repo }),
        (e) => e.status === 400 && e.code === 'calculated_field',
      );
      await repo.close();
    } finally {
      unregisterFormHooks('bad-non-calc');
      unregisterFormHooks('bad-other-stage');
    }
  });

  it('computes MEL Calendar Day 1 and Expiry across Cat A/B/C/D, month/year/leap-day rollovers, and UTC vs local midnight', () => {
    // Reference example: deferred 12/03, Cat C (10 days) -> Day 1 = 12/04/2026, Expires = 12/13/2026 2359Z / 2359 L
    assert.deepEqual(
      computeStage({
        stage: { id: 'defer' },
        values: { deferralDate: '2026-12-03', melCatC: true },
        settings: { melCalendarBasis: 'utc' },
      }),
      { calendarDay1: '12/04/2026', deferralExpires: '12/13/2026 2359Z' },
    );
    assert.deepEqual(
      computeStage({
        stage: { id: 'defer' },
        values: { deferralDate: '2026-12-03', melCatC: true },
        settings: { melCalendarBasis: 'local', melTimeZone: 'America/Denver' },
      }),
      { calendarDay1: '12/04/2026', deferralExpires: '12/13/2026 2359 L' },
    );

    // Cat B (3 days): leap year 2028-02-26 -> 02/29/2028; 2028-02-27 -> 03/01/2028; non-leap 2026-02-26 -> 03/01/2026
    assert.equal(
      computeMelSchedule({ deferralDate: '2028-02-26', category: 'B', settings: { melCalendarBasis: 'utc' } }).deferralExpires,
      '02/29/2028 2359Z',
    );
    assert.equal(
      computeMelSchedule({ deferralDate: '2028-02-27', category: 'B', settings: { melCalendarBasis: 'utc' } }).deferralExpires,
      '03/01/2028 2359Z',
    );
    assert.equal(
      computeMelSchedule({ deferralDate: '2026-02-26', category: 'B', settings: { melCalendarBasis: 'utc' } }).deferralExpires,
      '03/01/2026 2359Z',
    );

    // Month & year rollover + Cat D (120 days) + Cat A custom interval
    assert.deepEqual(
      computeMelSchedule({ deferralDate: '2026-12-28', category: 'C', settings: { melCalendarBasis: 'utc' } }),
      { calendarDay1: '12/29/2026', deferralExpires: '01/07/2027 2359Z' },
    );
    assert.equal(
      computeMelSchedule({ deferralDate: '2026-01-01', category: 'D', settings: { melCalendarBasis: 'utc' } }).deferralExpires,
      '05/01/2026 2359Z',
    );
    assert.equal(
      computeStage({
        stage: { id: 'defer' },
        values: { deferralDate: '2026-06-10', melCatA: true, melCatAInterval: '5' },
        settings: { melCalendarBasis: 'utc' },
      }).deferralExpires,
      '06/15/2026 2359Z',
    );
    assert.equal(
      validateStage({ stage: { id: 'defer', title: 'Defer' }, values: { deferralDate: '2026-06-10', melCatA: true } }).length,
      1,
    );

    // Discovery close to midnight: 2026-12-03 at 22:30 in America/Denver (MST, UTC-7) is 2026-12-04T05:30:00Z
    const nearMidnight = new Date('2026-12-04T05:30:00Z');
    assert.deepEqual(calendarDateForInstant(nearMidnight, { melCalendarBasis: 'utc' }), { year: 2026, month: 12, day: 4 });
    assert.deepEqual(
      calendarDateForInstant(nearMidnight, { melCalendarBasis: 'local', melTimeZone: 'America/Denver' }),
      { year: 2026, month: 12, day: 3 },
    );
    assert.deepEqual(
      computeStage({
        stage: { id: 'defer' },
        values: { melCatB: true },
        locked: { discoveredDate: '2026-12-03', discoveredTime: '22:30' },
        settings: { melCalendarBasis: 'local', melTimeZone: 'America/Denver' },
      }),
      { calendarDay1: '12/04/2026', deferralExpires: '12/06/2026 2359 L' },
    );
    assert.deepEqual(
      computeStage({
        stage: { id: 'defer' },
        values: { melCatB: true },
        locked: { discoveredDate: '2026-12-03', discoveredTime: '22:30' },
        settings: { melCalendarBasis: 'utc', melTimeZone: 'America/Denver' },
      }),
      { calendarDay1: '12/05/2026', deferralExpires: '12/07/2026 2359Z' },
    );
  });

  it('refuses overdue RTS unless rieUsed is set, respecting UTC vs local midnight and display banner', () => {
    const rtsStage = { id: 'rts', title: 'Return to Service' };
    // At 2026-12-14T03:30:00Z: UTC is Dec 14 (overdue for 12/13 2359Z), while Denver is Dec 13 20:30 (still valid for 12/13 2359 L)
    const lateEveningMountain = new Date('2026-12-14T03:30:00Z');

    assert.equal(
      validateStage({
        stage: rtsStage,
        locked: { deferralExpires: '12/13/2026 2359Z' },
        now: lateEveningMountain,
        settings: { melCalendarBasis: 'utc' },
      }).length,
      1,
    );
    assert.deepEqual(
      validateStage({
        stage: rtsStage,
        locked: { deferralExpires: '12/13/2026 2359Z', rieUsed: true },
        now: lateEveningMountain,
        settings: { melCalendarBasis: 'utc' },
      }),
      [],
    );
    assert.deepEqual(
      validateStage({
        stage: rtsStage,
        locked: { deferralExpires: '12/13/2026 2359 L' },
        now: lateEveningMountain,
        settings: { melCalendarBasis: 'local', melTimeZone: 'America/Denver' },
      }),
      [],
    );
    assert.equal(
      validateStage({
        stage: rtsStage,
        locked: { deferralExpires: '12/13/2026 2359 L' },
        now: new Date('2026-12-14T08:00:00Z'), // 01:00 Dec 14 in Denver -> overdue
        settings: { melCalendarBasis: 'local', melTimeZone: 'America/Denver' },
      }).length,
      1,
    );

    assert.match(
      melOverdueBannerText({ deferralExpires: '12/13/2026 2359Z' }, {}, lateEveningMountain),
      /MEL deferral overdue/,
    );
    assert.equal(
      melOverdueBannerText({ deferralExpires: '12/13/2026 2359Z', rieUsed: true }, {}, lateEveningMountain),
      '',
    );
    assert.equal(
      melOverdueBannerText({ deferralExpires: '12/13/2026 2359 L' }, { melTimeZone: 'America/Denver' }, lateEveningMountain),
      '',
    );
  });
});

describe('org maintenance settings, stageRoleOverrides, and /configure/ helpers', () => {
  it('validates /configure/ MEL calendar and stage role inputs and keeps HTML controls disabled initially', async () => {
    assert.deepEqual(validateMelCalendarInput({ melCalendarBasis: 'utc', melTimeZone: 'ignored' }), {
      ok: true,
      value: { melCalendarBasis: 'utc', melTimeZone: null },
    });
    assert.deepEqual(validateMelCalendarInput({ melCalendarBasis: 'local', melTimeZone: ' America/Denver ' }), {
      ok: true,
      value: { melCalendarBasis: 'local', melTimeZone: 'America/Denver' },
    });
    assert.equal(validateMelCalendarInput({ melCalendarBasis: 'local', melTimeZone: '' }).ok, false);
    assert.equal(validateMelCalendarInput({ melCalendarBasis: 'local', melTimeZone: 'Mars/Olympus_Mons' }).ok, false);

    assert.deepEqual(validateStageRolesInput(['mechanic', 'admin']), { ok: true, value: ['admin', 'mechanic'] });
    assert.equal(validateStageRolesInput([]).ok, false);
    assert.equal(validateStageRolesInput(['viewer']).ok, false);

    const html = await readFile(new URL('../public/configure/index.html', import.meta.url), 'utf8');
    for (const id of ['melBasisUtc', 'melBasisLocal', 'melTimeZone', 'saveMelBasisBtn']) {
      assert.match(html, new RegExp(`<(?:input|button)[^>]*id="${id}"[^>]*\\bdisabled\\b`));
    }
  });

  it('enforces rolesConfigurable, widens/restricts signers dynamically, preserves allowSameSigner, and logs unknown stored entries', async () => {
    const repo = await createRepository({ dbPath: ':memory:' });
    await repo.migrate();
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([200, 200]);
    const templateBytes = Buffer.from(await doc.save());

    const def = {
      id: 'role-override-demo',
      title: 'Role Override Demo',
      version: 1,
      template: 'template.pdf',
      hooks: 'mx-discrepancy-mel',
      fields: [
        field('tail'),
        field('sig0', 'signature'),
        field('deferralDate', 'date'),
        field('melCatB', 'checkbox'),
        field('calendarDay1', 'text', { type: 'calculated' }),
        field('deferralExpires', 'text', { type: 'calculated' }),
        field('sig1', 'signature'),
        field('reviewNote'),
        field('sig2', 'signature'),
      ],
      stages: [
        { id: 'report', title: 'Report', fields: ['tail', 'sig0'], signature: 'sig0', roles: ['pilot', 'mechanic', 'admin'] },
        {
          id: 'defer',
          title: 'Defer',
          fields: ['deferralDate', 'melCatB', 'calendarDay1', 'deferralExpires', 'sig1'],
          signature: 'sig1',
          roles: ['mechanic', 'admin'],
        },
        {
          id: 'review',
          title: 'Review',
          fields: ['reviewNote', 'sig2'],
          signature: 'sig2',
          roles: ['mechanic', 'admin'],
          rolesConfigurable: true,
          allowSameSigner: false,
        },
      ],
    };
    validateFormDefinition(def);
    const form = {
      def,
      templateBytes,
      templateSha256: '0'.repeat(64),
      handler: genericHandler,
      fieldsByName: new Map(def.fields.map((f) => [f.name, f])),
    };
    const fakeRegistry = {
      has: (id) => id === def.id,
      get: (id) => {
        if (id !== def.id) throw new Error('unknown');
        return form;
      },
      list: () => [{ id: def.id, title: def.title }],
    };
    await repo.upsertForm({ id: def.id, title: def.title, version: 1, templateSha256: '0'.repeat(64) });

    const admin = await repo.createUser({ email: 'a@example.com', displayName: 'Admin One', role: 'admin' });
    const mech1 = await repo.createUser({ email: 'm1@example.com', displayName: 'Mech One', role: 'mechanic' });
    const mech2 = await repo.createUser({ email: 'm2@example.com', displayName: 'Mech Two', role: 'mechanic' });
    const pilot = await repo.createUser({ email: 'p@example.com', displayName: 'Pilot One', role: 'pilot' });
    const SIG = fakeSignaturePng();

    // Reject override on non-rolesConfigurable stage and invalid roles
    await assert.rejects(
      () => updateOrgStageRoleOverrides(repo, fakeRegistry, { formId: def.id, stageId: 'defer', roles: ['admin'] }, { actorUserId: admin.id }),
      (e) => e.code === 'stage_roles_not_configurable' && e.status === 400,
    );
    await assert.rejects(
      () => updateOrgStageRoleOverrides(repo, fakeRegistry, { formId: def.id, stageId: 'review', roles: ['viewer'] }, { actorUserId: admin.id }),
      (e) => e.code === 'invalid_stage_roles' && e.status === 400,
    );

    // Unknown form/stage stored in DB is ignored with a warning (not a boot error)
    await repo.setAppSetting('org.stage_roles', {
      overrides: {
        'deleted-form': { review: ['admin'] },
        [def.id]: { 'deleted-stage': ['admin'], review: ['admin'] },
      },
    });
    const warnings = [];
    const loaded = await getOrgStageRoleOverrides(repo, {
      registry: fakeRegistry,
      logger: { warn: (msg) => warnings.push(msg) },
    });
    assert.equal(warnings.length, 2);
    assert.deepEqual(loaded.overrides, { [def.id]: { review: ['admin'] } });

    // Create open instance; defer under UTC, then change basis to local -> existing deferral keeps locked 2359Z!
    const { instance } = await createDraft({ form, body: { values: { tail: 'N123AB' } }, repo, actorUserId: pilot.id });
    await signStage({
      form,
      instanceId: instance.id,
      stageId: 'report',
      body: { values: { sig0: SIG } },
      config: { dryRun: true, outDir: '/tmp' },
      repo,
      registry: fakeRegistry,
      actorUserId: pilot.id,
      actorRole: 'pilot',
      signerName: pilot.displayName,
    });
    const deferSigned = await signStage({
      form,
      instanceId: instance.id,
      stageId: 'defer',
      body: { values: { deferralDate: '2026-12-03', melCatB: true, sig1: SIG } },
      config: { dryRun: true, outDir: '/tmp' },
      repo,
      registry: fakeRegistry,
      actorUserId: mech1.id,
      actorRole: 'mechanic',
      signerName: mech1.displayName,
    });
    assert.equal(deferSigned.body.instance.data.deferralExpires, '12/06/2026 2359Z');

    // Change org MEL calendar basis to local -> audited, applies to new deferrals only
    await updateOrgMaintenanceSettings(repo, {
      melCalendarBasis: 'local',
      melTimeZone: 'America/Denver',
      actorUserId: admin.id,
    });
    assert.equal((await getOrgMaintenanceSettings(repo)).melCalendarBasis, 'local');
    assert.equal((await repo.getSubmission(instance.id)).data.deferralExpires, '12/06/2026 2359Z');

    // Restrict review to ['admin'] -> mech2 (who did NOT sign earlier) is now forbidden!
    await updateOrgStageRoleOverrides(
      repo,
      fakeRegistry,
      { formId: def.id, stageId: 'review', roles: ['admin'] },
      { actorUserId: admin.id },
    );
    await assert.rejects(
      () =>
        signStage({
          form,
          instanceId: instance.id,
          stageId: 'review',
          body: { values: { reviewNote: 'checked', sig2: SIG } },
          config: { dryRun: true, outDir: '/tmp' },
          repo,
          registry: fakeRegistry,
          actorUserId: mech2.id,
          actorRole: 'mechanic',
          signerName: mech2.displayName,
        }),
      (e) => e.status === 403 && e.code === 'stage_role_forbidden',
    );

    // Widen review to ['pilot', 'mechanic', 'admin']:
    // pilot signed stage 0, so allowSameSigner: false still rejects pilot even though pilot role is now allowed!
    await updateOrgStageRoleOverrides(
      repo,
      fakeRegistry,
      { formId: def.id, stageId: 'review', roles: ['pilot', 'mechanic', 'admin'] },
      { actorUserId: admin.id },
    );
    const detail = await instanceDetail({ form, instanceId: instance.id, repo, registry: fakeRegistry });
    assert.deepEqual(detail.stages[2].roles, ['admin', 'pilot', 'mechanic']);
    await assert.rejects(
      () =>
        signStage({
          form,
          instanceId: instance.id,
          stageId: 'review',
          body: { values: { reviewNote: 'self-review', sig2: SIG } },
          config: { dryRun: true, outDir: '/tmp' },
          repo,
          registry: fakeRegistry,
          actorUserId: pilot.id,
          actorRole: 'pilot',
          signerName: pilot.displayName,
        }),
      (e) => e.status === 403 && e.code === 'same_signer_forbidden',
    );

    // Another pilot who did NOT sign earlier can now sign thanks to widened override!
    const pilot2 = await repo.createUser({ email: 'p2@example.com', displayName: 'Pilot Two', role: 'pilot' });
    const done = await signStage({
      form,
      instanceId: instance.id,
      stageId: 'review',
      body: { values: { reviewNote: 'approved', sig2: SIG } },
      config: { dryRun: true, outDir: '/tmp' },
      repo,
      registry: fakeRegistry,
      actorUserId: pilot2.id,
      actorRole: 'pilot',
      signerName: pilot2.displayName,
    });
    assert.equal(done.body.final, true);
    assert.equal(done.body.stageVerification.ok, true);

    const audits = await repo.listAudit({ limit: 50 });
    assert.ok(audits.some((a) => a.action === 'settings.mel_calendar_basis'));
    assert.ok(audits.some((a) => a.action === 'settings.stage_roles'));
    await repo.close();
  });
});
