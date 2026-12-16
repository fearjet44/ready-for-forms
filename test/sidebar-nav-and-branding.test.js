import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import {
  MAX_ORG_LOGO_BYTES,
  detectLogoImageType,
  parseOrgLogoDataUrl,
} from '../src/forms/org-settings.js';
import { loadRegistry } from '../src/forms/registry.js';
import {
  ACCOUNT_NAV_ITEM,
  SIDEBAR_STORAGE_KEY,
  buildNavSections,
  findActiveNavItem,
  isAutoCollapsePath,
  matchNavItem,
  resolveInitialSidebarState,
  toggleSidebarState,
  userInitials,
} from '../public/nav.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng } from './fixtures/values.js';
import {
  TEST_MFA_KEY,
  createAuthClient,
  loginAdminWithMfa,
  seedMfaAdmin,
  seedUser,
  silentLogger,
} from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

describe('Sidebar navigation model, route matching, and state helpers (public/nav.js)', () => {
  it('builds role- and feature-gated navigation groups (3A)', () => {
    const adminSections = buildNavSections({ role: 'admin' }, { batch: true, logbook: true });
    assert.deepEqual(
      adminSections.map((s) => s.label),
      ['Workspace', 'Form Studio', 'Administration'],
    );
    assert.deepEqual(
      adminSections[0].items.map((i) => i.id),
      ['forms', 'batch', 'records', 'logbook', 'guest-links'],
    );
    assert.deepEqual(
      adminSections[1].items.map((i) => i.id),
      ['vault', 'builder', 'delivery'],
    );
    assert.deepEqual(
      adminSections[2].items.map((i) => i.id),
      ['configure', 'admin'],
    );

    const pilotSections = buildNavSections({ role: 'pilot' }, { batch: true, logbook: true });
    assert.deepEqual(
      pilotSections.map((s) => s.label),
      ['Workspace'],
    );
    assert.deepEqual(
      pilotSections[0].items.map((i) => i.id),
      ['forms', 'batch', 'records', 'logbook', 'guest-links'],
    );

    const mechSections = buildNavSections({ role: 'mechanic' }, { batch: false, logbook: true });
    assert.deepEqual(
      mechSections[0].items.map((i) => i.id),
      ['forms', 'records', 'logbook', 'guest-links'],
    );

    const viewerSections = buildNavSections({ role: 'viewer' }, { batch: false, logbook: false });
    assert.deepEqual(
      viewerSections[0].items.map((i) => i.id),
      ['forms', 'records'],
    );

    assert.deepEqual(buildNavSections(null), []);
  });

  it('matches active routes accurately across all authenticated workspace paths', () => {
    const admin = { role: 'admin' };
    const features = { batch: true, logbook: true };
    const expected = [
      ['/', 'Workspace', 'forms'],
      ['/index.html', 'Workspace', 'forms'],
      ['/fill.html', 'Workspace', 'forms'],
      ['/forms/cdc-attachment-a/', 'Workspace', 'forms'],
      ['/batch/', 'Workspace', 'batch'],
      ['/records/', 'Workspace', 'records'],
      ['/logbook/', 'Workspace', 'logbook'],
      ['/guest-links/', 'Workspace', 'guest-links'],
      ['/vault/', 'Form Studio', 'vault'],
      ['/vault/form.html', 'Form Studio', 'vault'],
      ['/builder/', 'Form Studio', 'builder'],
      ['/delivery/', 'Form Studio', 'delivery'],
      ['/configure/', 'Administration', 'configure'],
      ['/admin/', 'Administration', 'admin'],
      ['/account.html', 'Account', 'account'],
    ];
    for (const [pathname, expectedSection, expectedId] of expected) {
      const match = findActiveNavItem(admin, features, pathname);
      assert.ok(match, `expected active match for ${pathname}`);
      assert.equal(match.sectionLabel, expectedSection, pathname);
      assert.equal(match.item.id, expectedId, pathname);
    }

    assert.equal(matchNavItem(ACCOUNT_NAV_ITEM, '/account.html'), true);
    assert.equal(matchNavItem(ACCOUNT_NAV_ITEM, '/admin/'), false);
    // Forms root must not match unrelated section sub-paths
    assert.equal(matchNavItem({ id: 'forms', href: '/' }, '/vault/'), false);
  });

  it('auto-collapses Visual Builder paths while honoring persisted state on other pages', () => {
    const store = new Map([[SIDEBAR_STORAGE_KEY, 'expanded']]);
    const storage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    };

    assert.equal(isAutoCollapsePath('/builder/'), true);
    assert.equal(isAutoCollapsePath('/builder'), true);
    assert.equal(isAutoCollapsePath('/vault/'), false);

    assert.equal(resolveInitialSidebarState({ pathname: '/builder/', storage }), 'collapsed');
    assert.equal(resolveInitialSidebarState({ pathname: '/', storage }), 'expanded');

    store.set(SIDEBAR_STORAGE_KEY, 'collapsed');
    assert.equal(resolveInitialSidebarState({ pathname: '/', storage }), 'collapsed');
    assert.equal(resolveInitialSidebarState({ pathname: '/admin/', storage: null }), 'expanded');

    assert.equal(toggleSidebarState('expanded'), 'collapsed');
    assert.equal(toggleSidebarState('collapsed'), 'expanded');
  });

  it('computes concise avatar initials', () => {
    assert.equal(userInitials('Chief Pilot'), 'CP');
    assert.equal(userInitials('Justin'), 'JU');
    assert.equal(userInitials('A B C'), 'AC');
    assert.equal(userInitials(''), 'U');
  });
});

describe('Org logo magic-byte validation and branding storage/HTTP API', () => {
  it('accepts valid PNG, JPEG, WebP, and GIF bytes and rejects SVG/malformed/oversize payloads', () => {
    const pngDataUrl = fakeSignaturePng();
    const parsedPng = parseOrgLogoDataUrl(pngDataUrl);
    assert.equal(parsedPng.mimeType, 'image/png');
    assert.ok(parsedPng.byteLength > 0);
    assert.match(parsedPng.sha256, /^[0-9a-f]{64}$/);

    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    assert.equal(detectLogoImageType(jpegBytes), 'image/jpeg');
    assert.equal(parseOrgLogoDataUrl(`data:image/jpeg;base64,${jpegBytes.toString('base64')}`).mimeType, 'image/jpeg');

    const webpBytes = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');
    assert.equal(detectLogoImageType(webpBytes), 'image/webp');
    assert.equal(parseOrgLogoDataUrl(`data:image/webp;base64,${webpBytes.toString('base64')}`).mimeType, 'image/webp');

    const gifBytes = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
    assert.equal(detectLogoImageType(gifBytes), 'image/gif');
    assert.equal(parseOrgLogoDataUrl(`data:image/gif;base64,${gifBytes.toString('base64')}`).mimeType, 'image/gif');

    // Reject SVG directly and disguised SVG inside image/png data URL
    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
    assert.throws(() => parseOrgLogoDataUrl(`data:image/svg+xml;base64,${svgB64}`), { status: 400, code: 'invalid_logo_image' });
    assert.throws(() => parseOrgLogoDataUrl(`data:image/png;base64,${svgB64}`), { status: 400, code: 'invalid_logo_image' });
    assert.equal(detectLogoImageType(Buffer.from('<svg></svg>')), null);
    assert.throws(() => parseOrgLogoDataUrl('not-a-data-url'), { status: 400, code: 'invalid_logo_image' });

    // Reject oversize logo > MAX_ORG_LOGO_BYTES
    const oversize = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(MAX_ORG_LOGO_BYTES),
    ]);
    assert.throws(
      () => parseOrgLogoDataUrl(`data:image/png;base64,${oversize.toString('base64')}`),
      { status: 400, code: 'logo_too_large' },
    );
  });

  for (const backend of batchBackends()) {
    describe(`HTTP endpoints for org branding and logo delivery (${backend.name})`, () => {
      let store;
      let repo;
      let server;
      let base;
      let adminUser;
      const pngDataUrl = fakeSignaturePng(180, 50);
      const pngBytes = Buffer.from(pngDataUrl.split(',')[1], 'base64');

      before(async () => {
        store = backend.create();
        repo = await store.open();
        await seedUser(repo, {
          email: 'pilot@example.com',
          displayName: 'Line Pilot',
          role: 'pilot',
          password: 'pilot-long-passphrase',
        });
        adminUser = await seedMfaAdmin(repo, {
          email: 'admin@example.com',
          displayName: 'Chief Pilot',
          password: 'admin-long-passphrase',
        });
        const config = loadConfig({ MFA_KEY: TEST_MFA_KEY });
        server = createServer({ config, registry, repo, logger: silentLogger }).listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;
      });

      after(async () => {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      });

      it('enforces admin+MFA authorization, serves uploaded logo bytes safely, and audits changes', async () => {
        // Initially no logo configured
        const emptyLogo = await fetch(`${base}/api/org/logo`);
        assert.equal(emptyLogo.status, 404);

        const initialCfgRes = await fetch(`${base}/api/config`);
        assert.equal(initialCfgRes.status, 200);
        const initialCfg = await initialCfgRes.json();
        assert.deepEqual(initialCfg.branding, { orgName: null, hasLogo: false, logoUrl: null });

        // Unauthenticated PUT rejected (401)
        const anonClient = createAuthClient(base);
        const unauthPut = await anonClient.req('PUT', '/api/admin/org-settings/branding', { json: { orgName: 'No' } });
        assert.equal(unauthPut.status, 401);

        // Non-admin PUT rejected (403)
        const pilotClient = createAuthClient(base);
        const pilotLogin = await pilotClient.login('pilot@example.com', 'pilot-long-passphrase');
        assert.equal(pilotLogin.status, 200);
        const pilotPut = await pilotClient.req('PUT', '/api/admin/org-settings/branding', { json: { orgName: 'No' } });
        assert.equal(pilotPut.status, 403);

        // Admin MFA login and upload branding + logo
        const adminClient = createAuthClient(base);
        await loginAdminWithMfa(adminClient, 'admin@example.com', 'admin-long-passphrase', adminUser.mfaSecret);

        const uploadRes = await adminClient.req('PUT', '/api/admin/org-settings/branding', {
          json: { orgName: 'Acme Air Services', logoDataUrl: pngDataUrl },
        });
        assert.equal(uploadRes.status, 200);
        const uploadBody = await uploadRes.json();
        assert.equal(uploadBody.branding.orgName, 'Acme Air Services');
        assert.equal(uploadBody.branding.hasLogo, true);
        assert.match(uploadBody.branding.logoUrl, /^\/api\/org\/logo\?v=[0-9a-f]{12}$/);

        // Public /api/org/logo serves raw PNG bytes with nosniff & ETag
        const logoRes = await fetch(`${base}${uploadBody.branding.logoUrl}`);
        assert.equal(logoRes.status, 200);
        assert.equal(logoRes.headers.get('content-type'), 'image/png');
        assert.equal(logoRes.headers.get('x-content-type-options'), 'nosniff');
        assert.ok(logoRes.headers.get('etag'));
        const fetchedBytes = Buffer.from(await logoRes.arrayBuffer());
        assert.deepEqual(fetchedBytes, pngBytes);

        // Both /api/auth/me and /api/config reflect branding
        const meRes = await adminClient.get('/api/auth/me');
        assert.equal(meRes.status, 200);
        const meBody = await meRes.json();
        assert.deepEqual(meBody.branding, {
          orgName: 'Acme Air Services',
          hasLogo: true,
          logoUrl: uploadBody.branding.logoUrl,
        });

        const cfgRes = await fetch(`${base}/api/config`);
        const cfgBody = await cfgRes.json();
        assert.deepEqual(cfgBody.branding, meBody.branding);

        // Updating orgName alone preserves the existing logo
        const renameRes = await adminClient.req('PUT', '/api/admin/org-settings/branding', {
          json: { orgName: 'Acme Jet Charter' },
        });
        assert.equal(renameRes.status, 200);
        const renameBody = await renameRes.json();
        assert.equal(renameBody.branding.orgName, 'Acme Jet Charter');
        assert.equal(renameBody.branding.hasLogo, true);
        assert.equal(renameBody.branding.logoUrl, uploadBody.branding.logoUrl);

        // DELETE /api/admin/org-settings/logo removes logo while preserving orgName
        const delRes = await adminClient.req('DELETE', '/api/admin/org-settings/logo');
        assert.equal(delRes.status, 200);
        const delBody = await delRes.json();
        assert.equal(delBody.branding.orgName, 'Acme Jet Charter');
        assert.equal(delBody.branding.hasLogo, false);
        assert.equal(delBody.branding.logoUrl, null);

        const missingAfterDel = await fetch(`${base}/api/org/logo`);
        assert.equal(missingAfterDel.status, 404);

        const audits = (await repo.listAudit({ entityType: 'setting', entityId: 'org.branding' }))
          .filter((a) => a.action === 'settings.org_branding');
        assert.equal(audits.length, 3);
      });
    });
  }
});

describe('Sidebar shell static assets and CSS contracts', () => {
  it('serves /nav.js cleanly and includes sidebar boot + responsive/queue rules in theme-init.js and CSS', async () => {
    const server = createServer({ config: loadConfig({}), logger: silentLogger }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const res = await fetch(`${base}/nav.js`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      await res.text();
    } finally {
      await new Promise((r) => server.close(r));
    }

    const themeInit = await readFile(new URL('../public/theme-init.js', import.meta.url), 'utf8');
    assert.match(themeInit, /dataset\.sidebar/);
    assert.match(themeInit, /r4f-sidebar/);
    assert.match(themeInit, /\/builder/);

    const appCss = await readFile(new URL('../public/app.css', import.meta.url), 'utf8');
    assert.match(appCss, /\.app-sidebar\b/);
    assert.match(appCss, /html\[data-sidebar='collapsed'\]/);
    assert.match(appCss, /@media\s*\(max-width:\s*959px\)/);
    assert.match(appCss, /\.sidebar-backdrop\b/);
    assert.match(appCss, /body\.queue-open\s+\.app-sidebar/);

    const batchCss = await readFile(new URL('../public/batch/batch.css', import.meta.url), 'utf8');
    assert.match(batchCss, /body\.queue-open\s*>\s*aside\.app-sidebar/);
  });
});
