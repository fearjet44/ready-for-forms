import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { listBuilderForms } from '../src/forms/builder-service.js';
import { loadPacksManifest, parseStarterPacks, resolveStarterPackFormIds } from '../src/forms/packs.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import { batchBackends } from './batch/backends.js';
import { createAuthClient, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const REAL_FORMS_DIR = new URL('../forms/', import.meta.url).pathname;
const AVIATION_FORM_IDS = ['tech-log-form1', 'aircraft-release', 'mx-discrepancy-mel', 'cdc-attachment-a'];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function blankPdf() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([612, 792]);
  return Buffer.from(await doc.save());
}

async function startServer({ config, registry, repo }) {
  const authService = createAuthService({ repo, config });
  const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function loginPilot(base, email = 'packs-pilot@example.com') {
  const client = createAuthClient(base);
  const res = await client.login(email, 'long-test-passphrase');
  assert.equal(res.status, 200);
  return client;
}

describe('starter-form packs manifest & parsing (#84 Phase 1A)', () => {
  it('forms/packs.json declares none + aviation, and every aviation form exists on disk and loads cleanly', async () => {
    const manifest = loadPacksManifest(REAL_FORMS_DIR);
    assert.ok(manifest, 'packs.json should exist in the bundled forms dir');
    assert.equal(manifest.version, 1);
    const byId = new Map(manifest.packs.map((p) => [p.id, p]));
    assert.deepEqual([...byId.keys()], ['none', 'aviation']);
    assert.deepEqual(byId.get('none').forms, []);
    assert.deepEqual(byId.get('none').capabilities, ['batch', 'custom-forms']);
    assert.deepEqual([...byId.get('aviation').forms].sort(), [...AVIATION_FORM_IDS].sort());

    for (const id of AVIATION_FORM_IDS) {
      assert.ok(existsSync(path.join(REAL_FORMS_DIR, id, 'form.json')), `forms/${id}/form.json should exist`);
    }
    // Loads cleanly through the real registry (definition validation + template pinning).
    const registry = loadRegistry(REAL_FORMS_DIR);
    for (const id of AVIATION_FORM_IDS) assert.ok(registry.has(id), `registry should load ${id}`);
    await registry.verifyTemplates();
  });

  it('loadPacksManifest returns null for a formsDir without packs.json', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'r4f-packs-none-'));
    try {
      assert.equal(loadPacksManifest(tmp), null);
      assert.equal(loadPacksManifest(path.join(tmp, 'does-not-exist')), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parseStarterPacks defaults to aviation, splits/trims/lowercases/dedupes, and handles "none"', () => {
    assert.deepEqual(parseStarterPacks(undefined), ['aviation']);
    assert.deepEqual(parseStarterPacks(''), ['aviation']);
    assert.deepEqual(parseStarterPacks('   '), ['aviation']);
    assert.deepEqual(parseStarterPacks('none'), ['none']);
    assert.deepEqual(parseStarterPacks(' NONE '), ['none']);
    assert.deepEqual(parseStarterPacks('aviation'), ['aviation']);
    assert.deepEqual(parseStarterPacks(' Aviation '), ['aviation']);
    assert.deepEqual(parseStarterPacks('aviation,AVIATION'), ['aviation']);
    assert.deepEqual(parseStarterPacks('none,none'), ['none']);
    // "none" combined with real pack ids is dropped.
    assert.deepEqual(parseStarterPacks('none,aviation'), ['aviation']);
    assert.deepEqual(parseStarterPacks('aviation,none'), ['aviation']);
  });

  it('resolveStarterPackFormIds: none → empty Set, missing manifest → null, unknown pack throws', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'r4f-packs-resolve-'));
    try {
      // "none" yields an empty Set even without a packs.json on disk.
      assert.deepEqual([...resolveStarterPackFormIds(tmp, ['none'])], []);
      assert.deepEqual([...resolveStarterPackFormIds(REAL_FORMS_DIR, ['none'])], []);
      // No manifest on disk → null (no disk filter: load all valid form dirs as before).
      assert.equal(resolveStarterPackFormIds(tmp, ['aviation']), null);
      // Real manifest → union of the selected packs' forms.
      assert.deepEqual([...resolveStarterPackFormIds(REAL_FORMS_DIR, ['aviation'])].sort(), [...AVIATION_FORM_IDS].sort());
      assert.deepEqual([...resolveStarterPackFormIds(REAL_FORMS_DIR, ['aviation', 'aviation'])].sort(), [...AVIATION_FORM_IDS].sort());
      // Unknown pack id throws a clear error listing the valid ids.
      assert.throws(
        () => resolveStarterPackFormIds(REAL_FORMS_DIR, ['aviation', 'marine']),
        (err) => /Unknown STARTER_PACK/.test(err.message) && /"marine"/.test(err.message) && /none/.test(err.message) && /aviation/.test(err.message),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('loadConfig exposes starterPacks and starterPackRaw from STARTER_PACK', () => {
    assert.deepEqual(loadConfig({}).starterPacks, ['aviation']);
    assert.equal(loadConfig({}).starterPackRaw, '');
    assert.deepEqual(loadConfig({ STARTER_PACK: 'none' }).starterPacks, ['none']);
    assert.equal(loadConfig({ STARTER_PACK: 'none' }).starterPackRaw, 'none');
    assert.deepEqual(loadConfig({ STARTER_PACK: ' none , aviation ' }).starterPacks, ['aviation']);
    assert.equal(loadConfig({ STARTER_PACK: ' none , aviation ' }).starterPackRaw, 'none , aviation');
  });
});

for (const backend of batchBackends()) {
  describe(`starter-form packs hydration & feature visibility (${backend.name}) (#84 Phase 1A)`, () => {
    it('STARTER_PACK=none: fresh DB sync seeds 0 forms, registry stays empty, Batch stays visible', async () => {
      const store = backend.create();
      const repo = await store.open();
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: 'true', FORMS_DIR: REAL_FORMS_DIR, STARTER_PACK: 'none' });
      assert.deepEqual(config.starterPacks, ['none']);
      const registry = loadRegistry(REAL_FORMS_DIR, { starterPacks: config.starterPacks });
      assert.deepEqual(registry.ids(), []);
      await syncBundledFormsToRepo({ registry, repo });
      assert.deepEqual(await repo.listForms(), []);
      assert.deepEqual(registry.ids(), []);
      assert.deepEqual(await listBuilderForms({ formsDir: REAL_FORMS_DIR, repo, starterPacks: config.starterPacks }), []);

      const pilot = await seedUser(repo, { email: 'blank@example.com', displayName: 'Blank Workspace Pilot' });
      const { server, base } = await startServer({ config, registry, repo });
      try {
        const pilotC = await loginPilot(base, pilot.email);
        const forms = await (await pilotC.get('/api/forms')).json();
        assert.deepEqual(forms.forms, []);
        const me = await (await pilotC.get('/api/auth/me')).json();
        assert.deepEqual(me.features, { logbook: false, batch: true });
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });

    it('STARTER_PACK=aviation: fresh DB sync seeds all 4 forms inactive; Logbook appears only once tech-log-form1 is activated', async () => {
      const store = backend.create();
      const repo = await store.open();
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: 'true', FORMS_DIR: REAL_FORMS_DIR });
      assert.deepEqual(config.starterPacks, ['aviation']);
      const registry = loadRegistry(REAL_FORMS_DIR, { starterPacks: config.starterPacks });
      assert.deepEqual([...registry.ids()].sort(), [...AVIATION_FORM_IDS].sort());
      await syncBundledFormsToRepo({ registry, repo }); // defaultActive: false (#58)

      const rows = await repo.listForms();
      assert.equal(rows.length, 4);
      assert.ok(rows.every((r) => r.active === false), 'seeded bundled forms must be inactive by default (#58)');
      assert.ok(rows.every((r) => AVIATION_FORM_IDS.includes(r.id)));

      const pilot = await seedUser(repo, { email: 'aviation@example.com', displayName: 'Aviation Pilot' });
      const { server, base } = await startServer({ config, registry, repo });
      try {
        const pilotC = await loginPilot(base, pilot.email);
        let me = await (await pilotC.get('/api/auth/me')).json();
        assert.deepEqual(me.features, { logbook: false, batch: true });

        await repo.setFormActive({ id: 'tech-log-form1', active: true });
        me = await (await pilotC.get('/api/auth/me')).json();
        assert.deepEqual(me.features, { logbook: true, batch: true });
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });

    it('preserves existing DB forms when re-hydrating with STARTER_PACK=none and never adds unselected disk forms', async () => {
      const store = backend.create();
      const repo = await store.open();
      try {
        // A previously synced bundled form (no DB definition/template override) ...
        await repo.upsertForm({
          id: 'tech-log-form1',
          title: 'Aircraft Tech Log',
          version: 1,
          templateSha256: sha256(readFileSync(path.join(REAL_FORMS_DIR, 'tech-log-form1', 'template.pdf'))),
          origin: 'bundled',
          active: true,
          status: 'configured',
        });
        // ... a custom form stored entirely in the database ...
        const customPdf = await blankPdf();
        await repo.saveVaultForm({
          id: 'station-audit',
          title: 'Station Audit',
          templateSha256: sha256(customPdf),
          origin: 'custom',
          status: 'configured',
          active: false,
          definition: { id: 'station-audit', title: 'Station Audit', template: 'template.pdf', fields: [] },
          templatePdf: customPdf,
        });

        // Re-hydrate as if the operator switched STARTER_PACK to "none".
        const registry = loadRegistry(REAL_FORMS_DIR, { starterPacks: ['none'] });
        assert.deepEqual(registry.ids(), [], 'fresh disk load must be empty under STARTER_PACK=none');
        const ids = await registry.hydrateFromRepo(repo);
        assert.deepEqual([...ids].sort(), ['station-audit', 'tech-log-form1']);
        assert.ok(registry.has('tech-log-form1'), 'persisted bundled form must be preserved and loaded from disk');
        assert.ok(registry.has('station-audit'), 'custom DB-stored form must be preserved');
        assert.equal(registry.isActive('tech-log-form1'), true, 'persisted active state must survive');
        assert.equal(registry.isActive('station-audit'), false);
        assert.equal(registry.getMeta('tech-log-form1').hasDbOverride, false);
        assert.equal(registry.getMeta('station-audit').hasDbOverride, true);
        // No unselected bundled disk forms sneak in.
        for (const id of ['aircraft-release', 'mx-discrepancy-mel', 'cdc-attachment-a']) {
          assert.ok(!registry.has(id), `${id} must not load under STARTER_PACK=none`);
        }

        // Builder listing respects starterPacks while preserving persisted DB forms.
        const builderNone = await listBuilderForms({ formsDir: REAL_FORMS_DIR, repo, starterPacks: ['none'] });
        assert.deepEqual(builderNone.map((f) => f.id), ['station-audit', 'tech-log-form1']);

        // Partial DB override (DB definition only, relying on disk template.pdf) also survives STARTER_PACK=none.
        const releaseDef = JSON.parse(readFileSync(path.join(REAL_FORMS_DIR, 'aircraft-release', 'form.json'), 'utf8'));
        const releasePdf = readFileSync(path.join(REAL_FORMS_DIR, 'aircraft-release', 'template.pdf'));
        await repo.saveVaultForm({
          id: 'aircraft-release',
          title: 'Aircraft Release (Custom Title)',
          version: releaseDef.version || 1,
          templateSha256: sha256(releasePdf),
          origin: 'bundled',
          status: 'configured',
          active: true,
          definition: { ...releaseDef, title: 'Aircraft Release (Custom Title)' },
          templatePdf: null,
        });
        const registryPartial = loadRegistry(REAL_FORMS_DIR, { starterPacks: ['none'] });
        const idsPartial = await registryPartial.hydrateFromRepo(repo);
        assert.deepEqual([...idsPartial].sort(), ['aircraft-release', 'station-audit', 'tech-log-form1']);
        assert.equal(registryPartial.get('aircraft-release').def.title, 'Aircraft Release (Custom Title)');
        assert.equal(registryPartial.get('aircraft-release').templateBytes.length, releasePdf.length);
        assert.equal(registryPartial.getMeta('aircraft-release').hasDbOverride, true);

        // Switching back to aviation still preserves everything and loads the full pack.
        const registryAv = loadRegistry(REAL_FORMS_DIR, { starterPacks: ['aviation'] });
        const idsAv = await registryAv.hydrateFromRepo(repo);
        assert.deepEqual([...idsAv].sort(), [...AVIATION_FORM_IDS, 'station-audit'].sort());
      } finally {
        await repo.close();
        await store.dispose();
      }
    });

    it('BATCH_SIGNING_ENABLED=false hides Batch on /api/auth/me even on a blank workspace', async () => {
      const store = backend.create();
      const repo = await store.open();
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: 'true',
        FORMS_DIR: REAL_FORMS_DIR,
        STARTER_PACK: 'none',
        BATCH_SIGNING_ENABLED: 'false',
      });
      const registry = loadRegistry(REAL_FORMS_DIR, { starterPacks: config.starterPacks });
      await syncBundledFormsToRepo({ registry, repo });
      const pilot = await seedUser(repo, { email: 'batch-off@example.com', displayName: 'Batch Off Pilot' });
      const { server, base } = await startServer({ config, registry, repo });
      try {
        const pilotC = await loginPilot(base, pilot.email);
        const me = await (await pilotC.get('/api/auth/me')).json();
        assert.deepEqual(me.features, { logbook: false, batch: false });
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });
  });
}