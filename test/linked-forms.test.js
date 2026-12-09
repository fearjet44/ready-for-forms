import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { linkConfigErrors, validateRegistryLinks } from '../src/forms/links.js';
import { loadRegistry, validateFormDefinition, verifyTemplate } from '../src/forms/registry.js';
import { serialConfigErrors } from '../src/forms/serial.js';
import { fillPdf } from '../src/pdf/fill.js';
import { stampSerial } from '../src/pdf/stamp.js';
import { isDraftableForm, isLinkedChildForm, linkedRecordSummary, serialNoteText } from '../public/logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
import {
  createAuthClient,
  hexText,
  loginAdminWithMfa,
  pageContent,
  seedMfaAdmin,
  seedUser,
  silentLogger,
  TEST_MFA_KEY,
} from './helpers.js';

const FORMS_DIR = new URL('../forms/', import.meta.url).pathname;

function releaseValues(overrides = {}) {
  return {
    tail: 'N123AB',
    flight_date: '2026-11-03',
    regulation: '135',
    trip_number: 'ABJ-402',
    origin: 'KTEB',
    destination: 'KPBI',
    pic: 'A. Testpilot',
    sic: 'B. Samplecopilot',
    dispatcher: 'C. Dispatch',
    discrepancies_reviewed: true,
    mel_reviewed: true,
    weather_notams_reviewed: true,
    weight_balance_verified: true,
    open_mel_items: 'NONE',
    fuel_on_board: '9,400',
    fuel_required: '7,200',
    fuel_added: '350 gal',
    anti_ice_fluid: 'N/A',
    remarks: 'Test release.',
    accept_signature: fakeSignaturePng(),
    accept_date: '2026-11-03',
    ...overrides,
  };
}

describe('linked forms validation, template verification, and UI logic', () => {
  const registry = loadRegistry(FORMS_DIR);

  it('validates aircraft-release template and fillPdf/stampSerial rendering', async () => {
    const rel = registry.get('aircraft-release');
    await verifyTemplate(rel);
    assert.equal(rel.def.link.parentForm, 'tech-log-form1');
    assert.equal(rel.def.link.cardinality, 'one');
    assert.equal(rel.def.serial.inheritFromParent, true);

    const { bytes } = await fillPdf(rel, releaseValues());
    const stamped = await stampSerial(bytes, rel.def.serial.stamp, '3AB 000123');
    const doc = await PDFDocument.load(stamped);
    assert.equal(doc.getPageCount(), 1);
    const content = await pageContent(stamped, 0);
    assert.ok(content.includes(hexText('3AB 000123')));
  });

  it('validates linkConfigErrors, serialConfigErrors(inheritFromParent), and validateRegistryLinks', () => {
    const baseParent = {
      id: 'parent-form',
      title: 'Parent',
      template: 't.pdf',
      serial: { scopeField: 'tail', stamp: { rect: [0, 0, 100, 20] } },
      fields: [
        { name: 'tail', label: 'Tail', type: 'input', widget: 'text', source: 'data' },
        { name: 'sig', label: 'Sig', type: 'input', widget: 'signature', source: 'data' },
      ],
    };
    const baseChild = {
      id: 'child-form',
      title: 'Child',
      template: 't.pdf',
      link: {
        parentForm: 'parent-form',
        cardinality: 'one',
        serialMode: 'inherit',
        autoCreateParent: true,
        copyFromParent: { tail: 'tail' },
      },
      serial: { inheritFromParent: true, stamp: { rect: [0, 0, 100, 20] } },
      fields: [
        { name: 'tail', label: 'Tail', type: 'input', widget: 'text', source: 'data' },
        { name: 'sig', label: 'Sig', type: 'input', widget: 'signature', source: 'data' },
      ],
    };

    assert.deepEqual(linkConfigErrors(baseChild), []);
    assert.deepEqual(serialConfigErrors(baseChild), []);
    assert.doesNotThrow(() => validateFormDefinition(baseChild));
    assert.doesNotThrow(() =>
      validateRegistryLinks(
        new Map([
          ['parent-form', { def: baseParent }],
          ['child-form', { def: baseChild }],
        ]),
      ),
    );

    // Self-link & bad options
    assert.ok(linkConfigErrors({ ...baseChild, link: { ...baseChild.link, parentForm: 'child-form' } }).some((e) => /itself/.test(e)));
    assert.ok(linkConfigErrors({ ...baseChild, link: { ...baseChild.link, cardinality: 'two' } }).some((e) => /cardinality/.test(e)));
    assert.ok(linkConfigErrors({ ...baseChild, link: { ...baseChild.link, serialMode: 'own' } }).some((e) => /serialMode/.test(e)));
    assert.ok(linkConfigErrors({ ...baseChild, link: { ...baseChild.link, autoCreateParent: 'yes' } }).some((e) => /boolean/.test(e)));
    assert.ok(linkConfigErrors({ ...baseChild, link: { ...baseChild.link, copyFromParent: { tail: 'missing' } } }).some((e) => /missing/.test(e)));
    assert.ok(linkConfigErrors({ ...baseChild, serial: { scopeField: 'tail', stamp: { rect: [0, 0, 100, 20] } } }).some((e) => /inheritFromParent/.test(e)));

    // Inherited serial cannot set own counter options
    assert.ok(
      serialConfigErrors({ ...baseChild, serial: { inheritFromParent: true, prefix: 'X ', stamp: { rect: [0, 0, 100, 20] } } }).some((e) =>
        /cannot be set/.test(e),
      ),
    );

    // Cross-form checks
    assert.throws(() => validateRegistryLinks(new Map([['child-form', { def: baseChild }]])), /does not exist/);
    assert.throws(
      () =>
        validateRegistryLinks(
          new Map([
            ['grandparent', { def: baseParent }],
            ['parent-form', { def: { ...baseParent, link: { parentForm: 'grandparent', serialMode: 'none' }, serial: undefined } }],
            ['child-form', { def: baseChild }],
          ]),
        ),
      /cannot itself be a linked/,
    );
    assert.throws(
      () =>
        validateRegistryLinks(
          new Map([
            ['parent-form', { def: { ...baseParent, serial: undefined } }],
            ['child-form', { def: baseChild }],
          ]),
        ),
      /must define its own serial/,
    );
    assert.throws(
      () =>
        validateRegistryLinks(
          new Map([
            ['parent-form', { def: baseParent }],
            ['child-form', { def: { ...baseChild, link: { ...baseChild.link, copyFromParent: { nope: 'tail' } } } }],
          ]),
        ),
      /is not a field on parent-form/,
    );
  });

  it('exposes pure UI helpers for draftable & linked forms', () => {
    assert.equal(isDraftableForm({ drafts: true }), true);
    assert.equal(isDraftableForm({ stages: [{ id: 'a' }] }), true);
    assert.equal(isDraftableForm({}), false);
    assert.equal(isLinkedChildForm({ link: { parentForm: 'tech-log-form1' } }), true);
    assert.equal(isLinkedChildForm({}), false);
    assert.equal(serialNoteText({ serial: null }), 'issued when signed');
    assert.equal(serialNoteText({ serial: '3AB 000001', inherited: true, signed: false }), 'shared with linked form');
    assert.equal(serialNoteText({ serial: '3AB 000001', inherited: true, signed: true }), 'issued at signing');
    assert.equal(
      linkedRecordSummary({ id: 5, formId: 'tech-log-form1', formTitle: 'Tech Log', tail: 'N123AB', serial: null, status: 'draft' }),
      'Tech Log #5 · N123AB · DRAFT · draft',
    );
  });
});

for (const backend of batchBackends()) {
  describe(`Linked forms & lockstep serials HTTP end-to-end (${backend.name})`, () => {
    let store;
    let repo;
    let server;
    let base;
    let outDir;
    let pilot;
    let mech;
    let admin;
    let pilotC;
    let mechC;
    let adminC;

    before(async () => {
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-linked-out-'));
      const registry = loadRegistry(FORMS_DIR);
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      await repo.configureSerialScope({ scope: 'N123AB', prefix: '3AB ', padding: 6, startNumber: 1 });
      await repo.configureSerialScope({ scope: 'N456CD', prefix: '6CD ', padding: 6, startNumber: 10 });

      const config = { ...loadConfig({ DRY_RUN: '1', MFA_KEY: TEST_MFA_KEY }), outDir };
      pilot = await seedUser(repo, {
        email: 'link-pilot@example.com',
        displayName: 'A. Testpilot',
        role: 'pilot',
        password: 'pilot-long-passphrase',
        pin: '5678',
      });
      mech = await seedUser(repo, {
        email: 'link-mech@example.com',
        displayName: 'R. Wrench',
        role: 'mechanic',
        password: 'mech-long-passphrase',
        pin: '2468',
      });
      admin = await seedMfaAdmin(repo, {
        email: 'link-admin@example.com',
        displayName: 'C. Logbook',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      server = createServer({ config, registry, repo, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;
      pilotC = createAuthClient(base);
      mechC = createAuthClient(base);
      adminC = createAuthClient(base);
      assert.equal((await pilotC.login(pilot.email, 'pilot-long-passphrase')).status, 200);
      assert.equal((await mechC.login(mech.email, 'mech-long-passphrase')).status, 200);
      await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret);
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      rmSync(outDir, { recursive: true, force: true });
    });

    it('Release signed first issues lockstep serial on parent Tech Log; Tech Log signed second inherits it', async () => {
      // Create Tech Log Form 1 draft
      const f1DraftRes = await pilotC.post('/api/forms/tech-log-form1/instances', {
        values: { tail: 'N123AB', leg1_date: '2026-11-03', leg1_origin: 'KTEB', leg1_destination: 'KPBI', leg1_pic: 'A. Testpilot' },
      });
      assert.equal(f1DraftRes.status, 201);
      const f1Draft = await f1DraftRes.json();
      assert.equal(f1Draft.instance.status, 'draft');
      assert.equal(f1Draft.instance.serial, null);

      // Create linked Release draft -> copyFromParent prefills fields from Tech Log draft
      const relDraftRes = await pilotC.post('/api/forms/aircraft-release/instances', {
        parentSubmissionId: f1Draft.instance.id,
        values: { regulation: '135', discrepancies_reviewed: true, mel_reviewed: true, weather_notams_reviewed: true, weight_balance_verified: true, fuel_on_board: '9000', accept_date: '2026-11-03' },
      });
      assert.equal(relDraftRes.status, 201);
      const relDraft = await relDraftRes.json();
      assert.equal(relDraft.instance.parentSubmissionId, f1Draft.instance.id);
      assert.equal(relDraft.instance.data.tail, 'N123AB');
      assert.equal(relDraft.instance.data.origin, 'KTEB');
      assert.equal(relDraft.instance.data.pic, 'A. Testpilot');

      // Preview both -> no serial consumed
      assert.equal((await pilotC.post(`/api/forms/aircraft-release/instances/${relDraft.instance.id}/render`, { values: releaseValues() })).status, 200);
      assert.equal((await pilotC.post(`/api/forms/tech-log-form1/instances/${f1Draft.instance.id}/render`, { values: form1Values() })).status, 200);
      assert.equal((await repo.listSerials({ scope: 'N123AB' })).length, 0);

      // Sign Release FIRST -> allocates 3AB 000001
      const relSignRes = await pilotC.post(`/api/forms/aircraft-release/instances/${relDraft.instance.id}/stages/sign/sign`, {
        values: releaseValues(),
        intentConfirmed: true,
        pin: '5678',
      });
      assert.equal(relSignRes.status, 200);
      const relSigned = await relSignRes.json();
      assert.equal(relSigned.serial, '3AB 000001');
      assert.equal((await repo.listSerials({ scope: 'N123AB' })).length, 1);

      // Parent Tech Log draft now sees the inherited serial & linked Release
      const f1Refreshed = await (await pilotC.get(`/api/forms/tech-log-form1/instances/${f1Draft.instance.id}`)).json();
      assert.equal(f1Refreshed.instance.serial, '3AB 000001');
      assert.equal(f1Refreshed.linked.length, 1);
      assert.equal(f1Refreshed.linked[0].id, relDraft.instance.id);

      // Sign Tech Log Returning SECOND -> inherits exact same serial without allocating a second one
      const f1SignRes = await pilotC.post(`/api/forms/tech-log-form1/instances/${f1Draft.instance.id}/stages/sign/sign`, {
        values: form1Values(),
        intentConfirmed: true,
        pin: '5678',
      });
      assert.equal(f1SignRes.status, 200);
      const f1Signed = await f1SignRes.json();
      assert.equal(f1Signed.serial, '3AB 000001');
      assert.equal((await repo.listSerials({ scope: 'N123AB' })).length, 1);

      // Both retained PDFs download & pass SHA-256 verification, and /api/records/:id exposes parent/linked
      for (const id of [f1Draft.instance.id, relDraft.instance.id]) {
        const rec = await (await pilotC.get(`/api/records/${id}`)).json();
        assert.equal(rec.record.serial, '3AB 000001');
        const pdfRes = await pilotC.get(`/api/records/${id}/pdf`);
        assert.equal(pdfRes.status, 200);
        const bytes = Buffer.from(await pdfRes.arrayBuffer());
        assert.equal(createHash('sha256').update(bytes).digest('hex'), pdfRes.headers.get('x-pdf-sha256'));
      }
    });

    it('Tech Log signed first via /submit -> Release signed second inherits same serial', async () => {
      const f1Res = await pilotC.post('/api/forms/tech-log-form1/submit', {
        values: form1Values(),
        pin: '5678',
        intentConfirmed: true,
      });
      assert.equal(f1Res.status, 200);
      const f1 = await f1Res.json();
      assert.equal(f1.serial, '3AB 000002');

      // Available parents list includes f1 before Release is created
      const availBefore = await (await pilotC.get('/api/forms/tech-log-form1/instances?availableForChild=aircraft-release')).json();
      assert.ok(availBefore.instances.some((i) => i.id === f1.submissionId));

      // Submit Release linked to f1
      const relRes = await mechC.post('/api/forms/aircraft-release/submit', {
        parentSubmissionId: f1.submissionId,
        values: releaseValues(),
        pin: '2468',
        intentConfirmed: true,
      });
      assert.equal(relRes.status, 200);
      const rel = await relRes.json();
      assert.equal(rel.serial, '3AB 000002');
      assert.equal(rel.parentSubmissionId, f1.submissionId);
      assert.equal((await repo.listSerials({ scope: 'N123AB' })).length, 2);

      // Available parents list no longer includes f1
      const availAfter = await (await pilotC.get('/api/forms/tech-log-form1/instances?availableForChild=aircraft-release')).json();
      assert.equal(availAfter.instances.some((i) => i.id === f1.submissionId), false);
    });

    it('Standalone Release auto-creates Tech Log parent draft, enforces cardinality=one, tail locks, and draft discard rules', async () => {
      // Standalone Release without parentSubmissionId -> auto-creates Tech Log draft
      const relDraftRes = await pilotC.post('/api/forms/aircraft-release/instances', {
        values: { tail: 'N456CD', flight_date: '2026-11-03' },
      });
      assert.equal(relDraftRes.status, 201);
      const relDraft = await relDraftRes.json();
      const parentId = relDraft.instance.parentSubmissionId;
      assert.ok(parentId > 0);
      assert.equal(relDraft.parent.formId, 'tech-log-form1');
      assert.equal(relDraft.parent.tail, 'N456CD');

      // Cardinality = one blocks second active Release on same Tech Log
      const dupRes = await pilotC.post('/api/forms/aircraft-release/instances', {
        parentSubmissionId: parentId,
        values: { tail: 'N456CD' },
      });
      assert.equal(dupRes.status, 409);
      assert.equal((await dupRes.json()).code, 'already_linked');

      // Tail mismatch rejected
      const badTailRes = await pilotC.patch(`/api/forms/aircraft-release/instances/${relDraft.instance.id}`, {
        values: { tail: 'N999ZZ' },
      });
      assert.equal(badTailRes.status, 400);
      assert.equal((await badTailRes.json()).code, 'tail_mismatch');

      // Discard unserialized Release draft -> allows creating a new Release on the same Tech Log
      assert.equal((await pilotC.post(`/api/forms/aircraft-release/instances/${relDraft.instance.id}/discard`, {})).status, 200);
      const rel2Res = await pilotC.post('/api/forms/aircraft-release/instances', {
        parentSubmissionId: parentId,
        values: { tail: 'N456CD' },
      });
      assert.equal(rel2Res.status, 201);
      const rel2 = await rel2Res.json();

      // Sign rel2 -> issues 6CD 000010 on parentId
      const rel2Sign = await pilotC.post(`/api/forms/aircraft-release/instances/${rel2.instance.id}/stages/sign/sign`, {
        values: releaseValues({ tail: 'N456CD' }),
        intentConfirmed: true,
        pin: '5678',
      });
      assert.equal(rel2Sign.status, 200);
      assert.equal((await rel2Sign.json()).serial, '6CD 000010');

      // Parent Tech Log draft cannot be discarded once Release issued the shared serial
      const discardParent = await pilotC.post(`/api/forms/tech-log-form1/instances/${parentId}/discard`, {});
      assert.equal(discardParent.status, 409);
      assert.equal((await discardParent.json()).code, 'has_serial');

      // Parent Tech Log tail cannot be changed after serial is issued
      const lockTailRes = await pilotC.patch(`/api/forms/tech-log-form1/instances/${parentId}`, {
        values: { tail: 'N999ZZ' },
      });
      assert.equal(lockTailRes.status, 409);
      assert.equal((await lockTailRes.json()).code, 'tail_locked');

      // Admin voids 6CD 000010 -> voids BOTH parent & child with one reason & one audit entry
      const voidRes = await adminC.post('/api/admin/serials/void', {
        scope: 'N456CD',
        number: 10,
        reason: 'Flight cancelled due to weather',
      });
      assert.equal(voidRes.status, 200);
      const voidBody = await voidRes.json();
      const voidedRel2 = voidBody.linkedSubmissions.find((s) => s.id === rel2.instance.id);
      assert.ok(voidedRel2);
      assert.equal(voidedRel2.status, 'void');

      const serialAudit = await repo.listAudit({ entityType: 'serial', entityId: 'N456CD:10' });
      const voidAuditEntry = serialAudit.find((a) => a.action === 'serial.void');
      assert.deepEqual(voidAuditEntry.details.linkedSubmissionIds, [rel2.instance.id]);

      const recordsBySerial = await (await pilotC.get('/api/records?serial=6CD%20000010')).json();
      assert.ok(recordsBySerial.records.some((r) => r.id === parentId));
      assert.ok(recordsBySerial.records.some((r) => r.id === rel2.instance.id));
      assert.ok(recordsBySerial.records.every((r) => r.status === 'void' && r.serialStatus === 'void'));

      // Discarding an unserialized parent draft cascades to its unsigned child draft
      const p3 = await (await pilotC.post('/api/forms/tech-log-form1/instances', { values: { tail: 'N456CD' } })).json();
      const c3 = await (await pilotC.post('/api/forms/aircraft-release/instances', { parentSubmissionId: p3.instance.id, values: {} })).json();
      assert.equal((await pilotC.post(`/api/forms/tech-log-form1/instances/${p3.instance.id}/discard`, {})).status, 200);
      assert.equal((await repo.getSubmission(c3.instance.id)).status, 'void');
    });

    it('supports global serial scheme in lockstep and preserves valid audit & stage chains', async () => {
      assert.equal((await adminC.patch('/api/admin/serial-settings', { scheme: 'global' })).status, 200);
      await repo.configureSerialScope({ scope: 'global', prefix: 'GLB-', padding: 5, startNumber: 50 });

      const relRes = await pilotC.post('/api/forms/aircraft-release/instances', {
        sign: true,
        values: releaseValues({ tail: 'N777GL' }),
        intentConfirmed: true,
        pin: '5678',
      });
      assert.equal(relRes.status, 200);
      const rel = await relRes.json();
      assert.equal(rel.serial, 'GLB-00050');

      const f1Res = await pilotC.post(`/api/forms/tech-log-form1/instances/${rel.instance.parentSubmissionId}/stages/sign/sign`, {
        values: form1Values({ tail: 'N777GL' }),
        intentConfirmed: true,
        pin: '5678',
      });
      assert.equal(f1Res.status, 200);
      assert.equal((await f1Res.json()).serial, 'GLB-00050');

      assert.equal((await repo.verifyAuditChain()).ok, true);
      assert.equal((await repo.verifyStageChains()).ok, true);
    });
  });
}
