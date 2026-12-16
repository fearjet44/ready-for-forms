import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { createBatchService } from '../src/batch/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import {
  CURRENT_SIGNATURE_VALUE,
  NEW_SIGNATURE_VALUE,
  resolveStep2SignatureSelection,
} from '../public/batch/logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const pub = (rel) => readFileSync(new URL('../public/' + rel, import.meta.url), 'utf8');
const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

async function twoPngs() {
  const sigA = fakeSignaturePng();
  // Create a distinct second valid 2x2 PNG via raw IHDR/IDAT or fakeSignaturePng variant
  const canvasPngB = Buffer.from(sigA.split(',')[1], 'base64');
  // Flip one pixel or modify PNG via pdf-lib check: simplest valid distinct PNG is another pixel color generated cleanly
  // Build minimal valid 2x2 RGB PNG (distinct SHA-256 from sigA)
  const { deflateSync } = await import('node:zlib');
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.from([0, 10, 20, 30, 10, 20, 30, 0, 10, 20, 30, 10, 20, 30]);
  const pngB = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const sigB = `data:image/png;base64,${pngB.toString('base64')}`;
  assert.notEqual(sigA, sigB);
  assert.equal(canvasPngB.subarray(1, 4).toString(), 'PNG');
  return { sigA, sigB };
}

describe('Issue #82 pure Step 2 picker logic & HTML/JS invariants', () => {
  it('resolves Step 2 picker state across empty, non-default, default auto-apply, current batch, and completed batches', () => {
    // 1. No saved signatures -> <New Signature>
    const empty = resolveStep2SignatureSelection({ batch: { hasSignature: false }, savedSigners: [] });
    assert.equal(empty.mode, 'new');
    assert.equal(empty.selectedValue, NEW_SIGNATURE_VALUE);
    assert.equal(empty.autoApplyProfileId, null);
    assert.deepEqual(empty.options, [{ value: NEW_SIGNATURE_VALUE, label: '<New Signature>' }]);

    // 2. Saved signatures without default on unsigned batch -> <New Signature>
    const nonDefaultList = [{ id: 10, name: 'Alex Morgan', hasSignature: true, isDefault: false }];
    const noDef = resolveStep2SignatureSelection({
      batch: { hasSignature: false },
      savedSigners: nonDefaultList,
      defaultSignerId: null,
    });
    assert.equal(noDef.mode, 'new');
    assert.equal(noDef.selectedValue, NEW_SIGNATURE_VALUE);
    assert.equal(noDef.autoApplyProfileId, null);
    assert.equal(noDef.options.length, 2);

    // 3. Saved default signature on fresh batch -> preselected and auto-applied with zero extra clicks
    const withDefaultList = [
      { id: 12, name: 'Justin E. Hagemeier', hasSignature: true, isDefault: true },
      { id: 10, name: 'Alex Morgan', hasSignature: true, isDefault: false },
    ];
    const autoDef = resolveStep2SignatureSelection({
      batch: { hasSignature: false },
      savedSigners: withDefaultList,
      defaultSignerId: 12,
    });
    assert.equal(autoDef.mode, 'saved');
    assert.equal(autoDef.selectedValue, '12');
    assert.equal(autoDef.autoApplyProfileId, 12);
    assert.deepEqual(autoDef.options, [
      { value: '12', label: 'Justin E. Hagemeier (Default)' },
      { value: '10', label: 'Alex Morgan' },
      { value: NEW_SIGNATURE_VALUE, label: '<New Signature>' },
    ]);

    // 4. Existing batch already has matching saved profile -> no redundant auto-apply
    const matchedBatch = resolveStep2SignatureSelection({
      batch: { hasSignature: true, signerProfileId: 10, signerName: 'Alex Morgan' },
      savedSigners: withDefaultList,
      defaultSignerId: 12,
    });
    assert.equal(matchedBatch.mode, 'saved');
    assert.equal(matchedBatch.selectedValue, '10');
    assert.equal(matchedBatch.autoApplyProfileId, null);

    // 5. Existing batch has unsaved one-off signature -> prepends CURRENT_SIGNATURE_VALUE
    const unsavedBatch = resolveStep2SignatureSelection({
      batch: { hasSignature: true, signerProfileId: 99, signerName: 'One Off' },
      savedSigners: withDefaultList,
      defaultSignerId: 12,
    });
    assert.equal(unsavedBatch.mode, 'current');
    assert.equal(unsavedBatch.selectedValue, CURRENT_SIGNATURE_VALUE);
    assert.equal(unsavedBatch.autoApplyProfileId, null);
    assert.equal(unsavedBatch.options[0].label, 'One Off (Current batch)');

    // 6. Completed batch without signature -> does not auto-apply default
    const completed = resolveStep2SignatureSelection({
      batch: { hasSignature: false, completedAt: '2026-12-16T18:00:00Z' },
      savedSigners: withDefaultList,
      defaultSignerId: 12,
    });
    assert.equal(completed.mode, 'new');
    assert.equal(completed.autoApplyProfileId, null);
  });

  it('uses single picker without #useSaved on Batch Step 2 and includes Account Default Signature controls', () => {
    const batchHtml = pub('batch/index.html');
    const batchJs = pub('batch/batch.js');
    const acctHtml = pub('account.html');
    const acctJs = pub('account.js');

    // No separate "Use saved" button; single picker + mutually exclusive panels
    assert.equal(batchHtml.includes('id="useSaved"'), false);
    for (const id of ['profile', 'savedSigPanel', 'savedSigPreview', 'newSigPanel', 'signerName', 'pad', 'saveSig']) {
      assert.equal(batchHtml.includes(`id="${id}"`), true, `batch/index.html missing #${id}`);
    }
    assert.doesNotMatch(batchHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
    assert.doesNotMatch(batchJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);

    // Account Default Signature card & CSP hygiene
    for (const id of [
      'default-signature',
      'defaultSigSavedView',
      'defaultSigPreview',
      'replaceDefaultSigBtn',
      'clearDefaultSigBtn',
      'defaultSigEditor',
      'defaultSigForm',
      'defaultSigName',
      'defaultSigPad',
      'saveDefaultSigBtn',
    ]) {
      assert.equal(acctHtml.includes(`id="${id}"`), true, `account.html missing #${id}`);
    }
    assert.doesNotMatch(acctHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
    assert.doesNotMatch(acctJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.doesNotMatch(acctJs, /(?:^|\n)(?:(?:const|let|var)\s+[^;\n]*=\s*)?(?:await|for\s+await)\b/);
  });
});

for (const backend of batchBackends()) {
  describe(`Issue #82 Account Default Signature & Batch Ownership E2E (${backend.name})`, () => {
    let dir;

    before(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'r4f-issue82-'));
    });

    after(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('sets, serves, replaces, applies, and safely clears default signatures while preserving historical batches and user isolation', async () => {
      const store = backend.create();
      const repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      const { sigA, sigB } = await twoPngs();

      const config = {
        ...loadConfig({ DRY_RUN: '1', R4F_PLAN: 'team', MFA_KEY: TEST_MFA_KEY }),
        outDir: path.join(dir, `out-${backend.name}`),
      };
      const authService = createAuthService({ repo, config });
      const batchService = createBatchService({ repo, limits: config.batch });

      const admin = await seedMfaAdmin(repo, {
        email: 'admin@example.com',
        displayName: 'Admin One',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      const userA = await seedUser(repo, {
        email: 'usera@example.com',
        displayName: 'Justin E. Hagemeier',
        role: 'pilot',
        password: 'usera-long-passphrase',
        pin: '4321',
      });
      const userB = await seedUser(repo, {
        email: 'userb@example.com',
        displayName: 'Alex Morgan',
        role: 'pilot',
        password: 'userb-long-passphrase',
        pin: '5678',
      });

      const server = createServer({ config, registry, repo, authService, batchService, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        const cAdmin = createAuthClient(base);
        await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret, Date.now());

        const cA = createAuthClient(base);
        assert.equal((await cA.login(userA.email, 'usera-long-passphrase')).status, 200);

        const cB = createAuthClient(base);
        assert.equal((await cB.login(userB.email, 'userb-long-passphrase')).status, 200);

        // 1. Initially User A has no default signature
        const initSig = await cA.get('/api/account/signature');
        assert.equal(initSig.status, 200);
        assert.deepEqual(await initSig.json(), { signature: null });
        assert.equal((await cA.get('/api/account/signature.png')).status, 404);

        // 2. Bearer API tokens are blocked on /api/account/signature* (#76 human-only boundary)
        const tokRes = await cAdmin.post('/api/admin/tokens', {
          name: 'Agent Token',
          userId: userA.id,
          scopes: ['batch:prepare', 'batch:read', 'records:read', 'forms:read'],
        });
        assert.equal(tokRes.status, 201);
        const { token: bearerToken } = await tokRes.json();

        const cTok = createAuthClient(base);
        for (const [method, p, opts] of [
          ['GET', '/api/account/signature', { bearer: bearerToken }],
          ['PUT', '/api/account/signature', { json: { name: 'Bot', signature: sigA }, bearer: bearerToken }],
          ['DELETE', '/api/account/signature', { bearer: bearerToken }],
        ]) {
          const r = await cTok.req(method, p, opts);
          assert.equal(r.status, 403);
          assert.equal((await r.json()).code, 'human_session_required');
        }

        // 3. Set User A default signature -> PNG served -> audited -> listed first in /api/batch/signers
        const set1 = await cA.put('/api/account/signature', { name: 'Justin E. Hagemeier', signature: sigA });
        assert.equal(set1.status, 200);
        const set1Body = await set1.json();
        assert.equal(set1Body.ok, true);
        assert.equal(set1Body.signature.name, 'Justin E. Hagemeier');
        const profileId1 = set1Body.signature.id;

        const pngRes1 = await cA.get('/api/account/signature.png');
        assert.equal(pngRes1.status, 200);
        assert.equal(pngRes1.headers.get('content-type'), 'image/png');
        const pngBuf1 = Buffer.from(await pngRes1.arrayBuffer());
        assert.equal(pngBuf1.subarray(1, 4).toString(), 'PNG');

        // 4. Replace default signature -> reuses same default profile, updates SHA
        const set2 = await cA.put('/api/account/signature', { name: 'J. Hagemeier', signature: sigB });
        assert.equal(set2.status, 200);
        const set2Body = await set2.json();
        assert.equal(set2Body.signature.id, profileId1);
        assert.notEqual(set2Body.signature.signatureSha256, set1Body.signature.signatureSha256);

        // User A's batch signers shows defaultSignerId first
        const signersA = await (await cA.get('/api/batch/signers')).json();
        assert.equal(signersA.defaultSignerId, profileId1);
        assert.equal(signersA.signers[0].id, profileId1);
        assert.equal(signersA.signers[0].isDefault, true);

        // 5. Cross-user isolation: User B cannot see or use User A's saved signature
        const signersB = await (await cB.get('/api/batch/signers')).json();
        assert.equal(signersB.defaultSignerId, null);
        assert.equal(signersB.signers.some((s) => s.id === profileId1), false);
        assert.equal((await cB.get(`/api/batch/signers/${profileId1}/signature.png`)).status, 403);

        const batchB = await (await cB.post('/api/batch/batches', { kind: 'generic' })).json();
        const stealRes = await cB.put(`/api/batch/batches/${batchB.batch.id}/signature`, {
          signerProfileId: profileId1,
          useSaved: true,
        });
        assert.equal(stealRes.status, 403);

        // 6. Apply User A default signature to a batch & sign one document
        const { batch: batchA } = await (await cA.post('/api/batch/batches', { kind: 'generic' })).json();
        const samplePdfDoc = await PDFDocument.create();
        samplePdfDoc.addPage([612, 792]);
        const samplePdfBytes = Buffer.from(await samplePdfDoc.save());

        const upRes = await cA.req('POST', `/api/batch/batches/${batchA.id}/documents?name=memo.pdf`, {
          body: samplePdfBytes,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(upRes.status, 201);
        const { document: docA } = await upRes.json();

        const applied = await cA.put(`/api/batch/batches/${batchA.id}/signature`, {
          signerProfileId: profileId1,
          useSaved: true,
        });
        assert.equal(applied.status, 200);
        const appliedBatch = (await applied.json()).batch;
        assert.equal(appliedBatch.signerProfileId, profileId1);
        assert.equal(appliedBatch.signerName, 'J. Hagemeier');
        assert.equal(appliedBatch.signatureSha256, set2Body.signature.signatureSha256);

        // Human-only token check on batch signature PUT & sign POST (#76)
        assert.equal(
          (
            await cTok.put(
              `/api/batch/batches/${batchA.id}/signature`,
              { signerProfileId: profileId1, useSaved: true },
              { bearer: bearerToken },
            )
          ).status,
          403,
        );
        assert.equal(
          (await cTok.post(`/api/batch/batches/${batchA.id}/documents/${docA.id}/sign`, {}, { bearer: bearerToken })).status,
          403,
        );

        assert.equal(
          (await cA.put(`/api/batch/batches/${batchA.id}/placement`, {
            placement: { page: 0, anchor: 'end', x: 0.12, y: 0.78, w: 0.34, h: 0.07 },
          })).status,
          200,
        );
        assert.equal(
          (await cA.post('/api/auth/verify-batch-pin', { pin: '4321', intentConfirmed: true })).status,
          200,
        );
        assert.equal((await cA.post(`/api/batch/batches/${batchA.id}/documents/${docA.id}/sign`, {})).status, 200);

        // 7. Clear default signature -> succeeds with no FK error; batch preserves its frozen PNG!
        const cleared = await cA.req('DELETE', '/api/account/signature');
        assert.equal(cleared.status, 200);
        assert.deepEqual(await cleared.json(), { ok: true, cleared: true, signature: null });

        assert.deepEqual(await (await cA.get('/api/account/signature')).json(), { signature: null });
        assert.equal((await cA.get('/api/account/signature.png')).status, 404);
        assert.equal((await (await cA.get('/api/batch/signers')).json()).defaultSignerId, null);

        // Frozen signature PNG on historical batch remains readable even after clearing default!
        const batchPngRes = await cA.get(`/api/batch/batches/${batchA.id}/signature.png`);
        assert.equal(batchPngRes.status, 200);
        const batchPngBuf = Buffer.from(await batchPngRes.arrayBuffer());
        assert.equal(batchPngBuf.subarray(1, 4).toString(), 'PNG');

        // 8. Verify audit chain integrity across set, replace, clear, and batch events
        const verifyRes = await cAdmin.get('/api/audit/verify');
        assert.equal(verifyRes.status, 200);
        assert.equal((await verifyRes.json()).ok, true);
      } finally {
        await new Promise((resolve) => server.close(resolve));
        await repo.close();
        await store.dispose();
      }
    });
  });
}
