import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { createRepository } from '../src/storage/index.js';
import {
  addChoiceOptionEllipse,
  boundingRectFromEllipses,
  createCircledCheckboxField,
  createChoiceWithEllipse,
  createOverlayField,
  DEFAULT_ELLIPSE_RX,
  DEFAULT_ELLIPSE_RY,
  duplicateFieldArray,
  ensureSerialStamp,
  formatFormJson,
  movePdfEllipse,
  movePdfRect,
  pdfEllipseToScreen,
  pdfRectToScreen,
  resizePdfEllipse,
  resizePdfRect,
  screenDragToPdfEllipse,
  screenDragToPdfRect,
  screenToPdfPoint,
  validateBuilderDraft,
  validateFormIdInput,
} from '../public/builder/builder-logic.js';
import {
  createAuthClient,
  ellipseCenters,
  hexText,
  imageCount,
  loginAdminWithMfa,
  pageContent,
  seedMfaAdmin,
  seedUser,
  silentLogger,
  TEST_MFA_KEY,
} from './helpers.js';

const REAL_FORMS_DIR = new URL('../forms/', import.meta.url).pathname;

async function makeBlankPdf({ width = 792, height = 612, pages = 1 } = {}) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([width, height]);
  return Buffer.from(await doc.save());
}

describe('Builder page markup, CSP, disabled defaults, and synchronous bindings', () => {
  it('hardens /builder/index.html against inline scripts, unauthenticated flashes, and deferred controls', async () => {
    const html = await readFile(new URL('../public/builder/index.html', import.meta.url), 'utf8');
    assert.match(html, /<html[^>]*data-theme="dark"/);
    assert.match(html, /<script src="\/theme-init\.js"><\/script>/);
    assert.match(html, /<link rel="stylesheet" href="\/app\.css"/);
    assert.match(html, /<link rel="stylesheet" href="\/builder\/builder\.css"/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);

    assert.doesNotMatch(html, /id="savePublishFormBtn"/);
    assert.match(html, /<label[^>]*for="formSelect"[^>]*>Form<\/label>/);
    const panelJsonIdx = html.indexOf('id="panelJson"');
    const downloadJsonIdx = html.indexOf('id="downloadJsonBtn"');
    assert.ok(panelJsonIdx !== -1 && downloadJsonIdx > panelJsonIdx, 'downloadJsonBtn sits inside Inspector JSON tab');
    assert.ok(html.indexOf('class="tool-strip') > html.indexOf('class="workspace"'), 'tool-strip sits below workspace');
    assert.match(html, /id="readonlyBanner"/);
    assert.match(html, /id="copyToEditBtn"/);

    for (const id of [
      'formSelect',
      'newFormBtn',
      'replacePdfBtn',
      'prevPageBtn',
      'nextPageBtn',
      'zoomOutBtn',
      'zoomFitBtn',
      'zoomInBtn',
      'undoBtn',
      'redoBtn',
      'previewPdfBtn',
      'downloadJsonBtn',
      'saveFormBtn',
      'copyToEditBtn',
      'toolSelectBtn',
      'toolRectBtn',
      'toolEllipseBtn',
      'toolStampBtn',
      'newWidgetSelect',
    ]) {
      assert.match(html, new RegExp(`<(?:input|select|button)[^>]*id="${id}"[^>]*\\bdisabled\\b`), `#${id} starts disabled`);
    }

    assert.match(html, /id="builderErr"[^>]*\baria-live="assertive"/);
    assert.match(html, /id="builderMsg"[^>]*\baria-live="assertive"/);
    for (const modalId of ['uploadFormModal', 'replacePdfModal', 'arrayModal', 'confirmModal']) {
      assert.match(html, new RegExp(`<dialog[^>]*id="${modalId}"[^>]*\\baria-labelledby="[^"]+"`));
      assert.doesNotMatch(html, new RegExp(`<dialog[^>]*id="${modalId}"[^>]*\\bopen\\b`));
    }
    assert.match(html, /<script type="module" src="\/builder\/builder\.js"><\/script>/);
  });

  it('registers form submit handlers synchronously in /builder/builder.js without top-level await or dialogs', async () => {
    const js = await readFile(new URL('../public/builder/builder.js', import.meta.url), 'utf8');
    assert.doesNotMatch(js, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.doesNotMatch(js, /(?:^|\n)(?:(?:const|let|var)\s+[^;\n]*=\s*)?(?:await|for\s+await)\b/);

    const initCall = js.indexOf('void init();');
    assert.ok(initCall !== -1, 'init() invocation exists');
    for (const formId of ['uploadFormForm', 'replacePdfForm', 'arrayForm', 'confirmModalForm']) {
      const bindIdx = js.indexOf(`$('${formId}').addEventListener('submit'`);
      assert.ok(bindIdx !== -1, `${formId} submit listener exists`);
      assert.ok(bindIdx < initCall, `${formId} submit listener bound before init()`);
    }
  });
});

describe('Builder pure coordinate geometry and form-definition helpers (builder-logic.js)', () => {
  it('converts between screen pixels and PDF bottom-left coordinates across portrait and landscape scales', () => {
    for (const { width, height } of [
      { width: 612, height: 792 },
      { width: 792, height: 612 },
    ]) {
      for (const scale of [0.75, 1, 1.5, 2]) {
        const rect = [118.8, 437.4, 53.1, 13.5];
        const sr = pdfRectToScreen(rect, height, scale);
        const rt = screenDragToPdfRect(sr.left, sr.top, sr.left + sr.width, sr.top + sr.height, width, height, scale);
        assert.deepEqual(rt, rect);

        const pt = screenToPdfPoint(sr.left, sr.top + sr.height, height, scale);
        assert.deepEqual(pt, { x: rect[0], y: rect[1] });
      }
    }
  });

  it('handles reverse drags, clamping, moves, and all 4 corner resize handles on rects', () => {
    const pageW = 792;
    const pageH = 612;
    // Bottom-right to top-left drag at scale 1
    const r = screenDragToPdfRect(300, 200, 180, 160, pageW, pageH, 1);
    assert.deepEqual(r, [180, 412, 120, 40]);

    const movedOut = movePdfRect(r, 999, 999, pageW, pageH);
    assert.deepEqual(movedOut, [672, 572, 120, 40]);

    assert.deepEqual(resizePdfRect([100, 100, 80, 20], 'se', 10, -5, pageW, pageH), [100, 95, 90, 25]);
    assert.deepEqual(resizePdfRect([100, 100, 80, 20], 'nw', -10, 5, pageW, pageH), [90, 100, 90, 25]);
    assert.deepEqual(resizePdfRect([100, 100, 80, 20], 'ne', 15, 10, pageW, pageH), [100, 100, 95, 30]);
    assert.deepEqual(resizePdfRect([100, 100, 80, 20], 'sw', 5, 5, pageW, pageH), [105, 105, 75, 15]);
    // Minimum dimension enforced
    const tiny = resizePdfRect([100, 100, 12, 10], 'nw', 50, -50, pageW, pageH);
    assert.equal(tiny[2], 6);
    assert.equal(tiny[3], 6);
  });

  it('creates, moves, resizes, and wraps option ellipses accurately', () => {
    const pageW = 792;
    const pageH = 612;
    // Click (<4px drag) places default radii ellipse centered at PDF point
    const clicked = screenDragToPdfEllipse(200, 100, 201, 101, pageW, pageH, 1);
    assert.deepEqual(clicked, { cx: 201, cy: 511, rx: DEFAULT_ELLIPSE_RX, ry: DEFAULT_ELLIPSE_RY });

    // Drag creates custom ellipse
    const dragged = screenDragToPdfEllipse(100, 200, 120, 212, pageW, pageH, 1);
    assert.deepEqual(dragged, { cx: 110, cy: 406, rx: 10, ry: 6 });

    const moved = movePdfEllipse(dragged, 15, -6, pageW, pageH);
    assert.deepEqual(moved, { cx: 125, cy: 400, rx: 10, ry: 6 });

    const resized = resizePdfEllipse(moved, 'ne', 2, 1.5, pageW, pageH);
    assert.deepEqual(resized, { cx: 125, cy: 400, rx: 12, ry: 7.5 });

    const se = pdfEllipseToScreen(resized, pageH, 2);
    assert.equal(se.cx, 250);
    assert.equal(se.width, 48);

    const wrap = boundingRectFromEllipses([
      { cx: 136.1, cy: 380.6, rx: 6.5, ry: 4.5 },
      { cx: 154.1, cy: 380.6, rx: 8.8, ry: 4.5 },
    ], 2);
    assert.ok(wrap[0] <= 128 && wrap[2] >= 30);
  });

  it('builds overlay fields, choice ellipses, serial stamps, and replicates 8-leg arrays', () => {
    const f1 = createOverlayField({ widget: 'text', page: 0, rect: [118.8, 437.4, 53.1, 13.5], existingFields: [] });
    assert.equal(f1.name, 'text');
    assert.equal(f1.source, 'overlay');

    const cb = createCircledCheckboxField({
      page: 0,
      circle: { cx: 161.9, cy: 321.2, rx: 4.5, ry: 4.5 },
      existingFields: [f1],
    });
    assert.equal(cb.widget, 'checkbox');
    assert.ok(Array.isArray(cb.rect) && cb.rect.length === 4);

    const reg1 = createChoiceWithEllipse({
      page: 0,
      circle: { cx: 136.1, cy: 380.6, rx: 6.5, ry: 4.5 },
      existingFields: [f1, cb],
      value: '91',
    });
    reg1.name = 'leg1_regulation';
    reg1.label = 'Leg 1 - Regulation';
    addChoiceOptionEllipse(reg1, { cx: 154.1, cy: 380.6, rx: 8.8, ry: 4.5 }, '135');
    assert.equal(reg1.options.length, 2);
    assert.ok(reg1.rect[0] <= 128);

    // Replicate legs 2..8 across at dxPt = 54pt (matching Tech Log Form 1 layout)
    const replicated = duplicateFieldArray(reg1, {
      count: 7,
      dxPt: 54,
      dyPt: 0,
      startIndex: 2,
      namePattern: 'leg{n}_regulation',
      labelPattern: 'Leg {n} - Regulation',
      pageWidth: 792,
      pageHeight: 612,
      existingFields: [f1, cb, reg1],
    });
    assert.equal(replicated.length, 7);
    assert.equal(replicated[0].name, 'leg2_regulation');
    assert.equal(replicated[6].name, 'leg8_regulation');
    assert.equal(replicated[6].options[0].cx, Math.round((136.1 + 7 * 54) * 10) / 10);
    assert.equal(replicated[6].rect[0], Math.round((reg1.rect[0] + 7 * 54) * 10) / 10);

    const def = { id: 'demo', title: 'Demo', template: 'template.pdf', fields: [f1, cb, reg1, ...replicated] };
    ensureSerialStamp(def, { page: 0, rect: [600, 560, 160, 24] });
    assert.equal(def.serial.scheme, 'global');
    assert.deepEqual(def.serial.stamp, { page: 0, rect: [600, 560, 160, 24] });

    // Preserves existing per-tail settings when moving stamp
    def.serial = { scopeField: 'text', prefix: '{tail:3} ', padding: 6, startNumber: 1, stamp: { page: 0, rect: [600, 560, 160, 24] } };
    ensureSerialStamp(def, { page: 0, rect: [610, 565, 160, 24] });
    assert.equal(def.serial.scopeField, 'text');
    assert.equal(def.serial.prefix, '{tail:3} ');

    assert.equal(validateBuilderDraft(def).ok, true);
    assert.equal(validateFormIdInput('flight-brief-1').ok, true);
    assert.equal(validateFormIdInput('Bad_Id').ok, false);
    const jsonText = formatFormJson(def);
    assert.match(jsonText, /"leg8_regulation"/);
    assert.ok(jsonText.endsWith('\n'));
  });
});

describe('Visual Field Builder Backend API & Live Registry Reload', () => {
  let tmpFormsDir;
  let repo;
  let registry;
  let server;
  let base;
  let mfaAdmin;

  before(async () => {
    tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-builder-'));
    cpSync(path.join(REAL_FORMS_DIR, 'tech-log-form1'), path.join(tmpFormsDir, 'tech-log-form1'), { recursive: true });
    repo = await createRepository({ dbPath: ':memory:' });
    await repo.migrate();
    const config = loadConfig({ DRY_RUN: '1', MFA_KEY: TEST_MFA_KEY, FORMS_DIR: tmpFormsDir });
    registry = loadRegistry(tmpFormsDir);
    const authService = createAuthService({ repo, config });
    server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
    mfaAdmin = await seedMfaAdmin(repo);
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    await repo.close();
    rmSync(tmpFormsDir, { recursive: true, force: true });
  });

  it('enforces Admin MFA, CSRF, non-token access, path traversal bounds, and PDF size/magic checks', async () => {
    // 401 unauthenticated
    const anon = createAuthClient(base);
    assert.equal((await anon.get('/api/admin/forms')).status, 401);

    // 403 for pilot/viewer/mechanic
    await seedUser(repo, { email: 'pilot-b@example.com', role: 'pilot' });
    const pilotC = createAuthClient(base);
    assert.equal((await pilotC.login('pilot-b@example.com', 'long-test-passphrase')).status, 200);
    assert.equal((await pilotC.get('/api/admin/forms')).status, 403);

    // Admin without MFA verification -> 403 mfa_enrollment_required
    const plainAdmin = await seedUser(repo, { email: 'plain-admin@example.com', role: 'admin' });
    const plainC = createAuthClient(base);
    await plainC.login(plainAdmin.email, 'long-test-passphrase');
    const noMfaRes = await plainC.get('/api/admin/forms');
    assert.equal(noMfaRes.status, 403);
    assert.equal((await noMfaRes.json()).code, 'mfa_enrollment_required');

    // Full MFA admin client
    const adminC = createAuthClient(base);
    await loginAdminWithMfa(adminC, mfaAdmin.email, 'admin-long-passphrase', mfaAdmin.mfaSecret);

    // CSRF missing -> 403
    const blankPdf = await makeBlankPdf();
    const noCsrfRes = await adminC.req('POST', '/api/admin/forms?id=csrf-test', {
      body: blankPdf,
      headers: { 'Content-Type': 'application/pdf' },
      csrf: false,
    });
    assert.equal(noCsrfRes.status, 403);

    // Bearer API token refused even for admin
    const tokRes = await adminC.post('/api/admin/tokens', {
      userId: mfaAdmin.id,
      name: 'Builder Bot',
      scopes: ['forms:read'],
    });
    assert.equal(tokRes.status, 201);
    const { token } = await tokRes.json();
    assert.equal((await anon.get('/api/admin/forms', { bearer: token })).status, 403);

    // Path traversal / invalid IDs rejected with 400
    for (const badId of ['..', '../escape', 'Bad_Id', '.hidden']) {
      const r = await adminC.req('POST', `/api/admin/forms?id=${encodeURIComponent(badId)}`, {
        body: blankPdf,
        headers: { 'Content-Type': 'application/pdf' },
      });
      assert.equal(r.status, 400, `Expected 400 for id=${badId}`);
    }

    // Invalid PDF bytes rejected
    const notPdf = await adminC.req('POST', '/api/admin/forms?id=not-a-pdf', {
      body: Buffer.from('PK\x03\x04fake docx payload'),
      headers: { 'Content-Type': 'application/pdf' },
    });
    assert.equal(notPdf.status, 400);

    // Oversize PDF (>15 MB declared Content-Length) rejected with 413
    const tooBigStatus = await new Promise((resolve, reject) => {
      const u = new URL('/api/admin/forms?id=huge-pdf', base);
      const req = http.request(
        u,
        {
          method: 'POST',
          headers: {
            Cookie: adminC.getCookie(),
            'X-R4F-CSRF': '1',
            'Content-Type': 'application/pdf',
            'Content-Length': String(16 * 1024 * 1024),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', () => {});
      req.on('timeout', () => reject(new Error('timed out')));
      req.end();
    });
    assert.equal(tooBigStatus, 413);

    // Fails closed with 503 when MFA_KEY is missing
    const noKeyCfg = loadConfig({ DRY_RUN: '1', FORMS_DIR: tmpFormsDir });
    const noKeySrv = createServer({ config: noKeyCfg, registry, repo, logger: silentLogger }).listen(0, '127.0.0.1');
    await new Promise((r) => noKeySrv.once('listening', r));
    try {
      const nkBase = `http://127.0.0.1:${noKeySrv.address().port}`;
      const res = await fetch(`${nkBase}/api/admin/forms`, { headers: { Cookie: adminC.getCookie() } });
      assert.equal(res.status, 503);
    } finally {
      await new Promise((r) => noKeySrv.close(r));
    }
  });

  it('uploads blank PDF, previews filled overlays + serial stamp, writes form.json, and reloads live registry', async () => {
    const e2eAdmin = await seedMfaAdmin(repo, { email: 'admin-e2e@example.com' });
    const adminC = createAuthClient(base);
    await loginAdminWithMfa(adminC, e2eAdmin.email, 'admin-long-passphrase', e2eAdmin.mfaSecret);

    const blankPdf = await makeBlankPdf({ width: 792, height: 612, pages: 1 });
    const uploadRes = await adminC.req('POST', '/api/admin/forms?id=custom-log&title=Custom%20Log', {
      body: blankPdf,
      headers: { 'Content-Type': 'application/pdf' },
    });
    assert.equal(uploadRes.status, 201);
    const staged = await uploadRes.json();
    assert.equal(staged.id, 'custom-log');
    assert.equal(staged.status, 'staged');
    assert.equal(staged.templateInfo.pageCount, 1);
    assert.deepEqual(staged.templateInfo.pages[0], { index: 0, width: 792, height: 612 });
    assert.equal(staged.templateInfo.acroFieldCount, 0);

    // Listed as staged; blank PDF downloadable
    const listRes = await adminC.get('/api/admin/forms');
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.forms.find((f) => f.id === 'custom-log')?.status, 'staged');

    const tplRes = await adminC.get('/api/admin/forms/custom-log/template.pdf');
    assert.equal(tplRes.status, 200);
    const tplBytes = Buffer.from(await tplRes.arrayBuffer());
    assert.equal(tplBytes.subarray(0, 5).toString(), '%PDF-');

    // Construct definition using builder-logic primitives (text, multiline, circled checkbox, circled choice, signature, stamp)
    const def = structuredClone(staged.def);
    def.title = 'Custom Flight Log';
    def.fields.push(
      { ...createOverlayField({ widget: 'text', page: 0, rect: [60, 520, 120, 18], existingFields: def.fields }), name: 'tail', label: 'Tail #' },
      { ...createOverlayField({ widget: 'multiline', page: 0, rect: [60, 400, 320, 64], existingFields: def.fields }), name: 'notes', label: 'Notes', lines: 3 },
      { ...createCircledCheckboxField({ page: 0, circle: { cx: 220, cy: 528, rx: 6, ry: 5 }, existingFields: def.fields }), name: 'ifr_flag', label: 'IFR' },
      {
        ...addChoiceList(
          createChoiceWithEllipse({ page: 0, circle: { cx: 280, cy: 528, rx: 7, ry: 5 }, existingFields: def.fields, value: '91' }),
          { cx: 310, cy: 528, rx: 9, ry: 5 },
          '135',
        ),
        name: 'reg',
        label: 'Regulation',
      },
      { ...createOverlayField({ widget: 'signature', page: 0, rect: [560, 40, 180, 42], existingFields: def.fields }), name: 'pic_sig', label: 'PIC Signature' },
    );
    ensureSerialStamp(def, { page: 0, rect: [590, 560, 160, 24] });

    // Live preview renders overlays, ellipses, signature PNG, and SERIAL NO. DRAFT
    const prevRes = await adminC.post('/api/admin/forms/custom-log/preview', { def });
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.headers.get('content-type'), 'application/pdf');
    const prevBytes = Buffer.from(await prevRes.arrayBuffer());
    const prevText = await pageContent(prevBytes, 0);
    assert.ok(prevText.includes(hexText('N123AB')), 'preview draws sample tail text');
    assert.ok(prevText.includes(hexText('DRAFT')), 'preview draws DRAFT stamp');
    assert.ok(ellipseCenters(prevText).length >= 2, 'preview draws circled checkbox + choice ellipse');
    assert.equal(await imageCount(prevBytes, 0), 1, 'preview embeds signature image');

    // Save writes forms/custom-log/form.json + DB bundle (inactive in Vault until activated)
    const saveRes = await adminC.put('/api/admin/forms/custom-log', { def });
    assert.equal(saveRes.status, 200);
    const saveBody = await saveRes.json();
    assert.equal(saveBody.saved, true);
    assert.equal(saveBody.active, false);
    assert.equal(saveBody.templateSha256, staged.templateInfo.sha256);

    const diskJson = readFileSync(path.join(tmpFormsDir, 'custom-log', 'form.json'), 'utf8');
    const parsedDisk = JSON.parse(diskJson);
    assert.equal(parsedDisk.templateSha256, staged.templateInfo.sha256);
    assert.equal(parsedDisk.fields.length, 5);
    assert.match(diskJson, /\n {4}\{"name":"tail"/, 'one-field-per-line formatting');

    // Invalid PUT (out-of-range page & broken rect) on inactive form returns 400 and preserves valid disk form.json
    const badDef = structuredClone(saveBody.def);
    badDef.fields[0].page = 9;
    const badSave = await adminC.put('/api/admin/forms/custom-log', { def: badDef });
    assert.equal(badSave.status, 400);
    assert.equal(readFileSync(path.join(tmpFormsDir, 'custom-log', 'form.json'), 'utf8'), diskJson);

    // Replace template PDF on inactive form updates templateSha256 on disk and reloads registry
    const newBlank = await makeBlankPdf({ width: 792, height: 612, pages: 2 });
    const replRes = await adminC.req('PUT', '/api/admin/forms/custom-log/template.pdf', {
      body: newBlank,
      headers: { 'Content-Type': 'application/pdf' },
    });
    assert.equal(replRes.status, 200);
    const replBody = await replRes.json();
    assert.equal(replBody.templateInfo.pageCount, 2);
    assert.notEqual(replBody.def.templateSha256, staged.templateInfo.sha256);
    assert.equal(registry.get('custom-log').templateSha256, replBody.templateInfo.sha256);

    // Newly saved custom form stays inactive in Vault (hidden from /api/forms) until activated
    const beforeActForms = await (await adminC.get('/api/forms')).json();
    assert.equal(beforeActForms.forms.some((f) => f.id === 'custom-log'), false);

    const actRes = await adminC.post('/api/admin/vault/forms/custom-log/activate', {});
    assert.equal(actRes.status, 200);

    // Once active, custom-log is read-only in Builder (409 form_active_readonly)
    const activeCustomPut = await adminC.put('/api/admin/forms/custom-log', { def: replBody.def });
    assert.equal(activeCustomPut.status, 409);
    assert.equal((await activeCustomPut.json()).code, 'form_active_readonly');

    // Public /api/forms now serves custom-log and POST /api/forms/custom-log/render works immediately
    const pubForms = await (await adminC.get('/api/forms')).json();
    assert.ok(pubForms.forms.some((f) => f.id === 'custom-log'));

    const renderRes = await adminC.post('/api/forms/custom-log/render', {
      values: { tail: 'N602AB', notes: 'Line A\nLine B', ifr_flag: true, reg: '135' },
    });
    assert.equal(renderRes.status, 200);
    const renderedText = await pageContent(Buffer.from(await renderRes.arrayBuffer()), 0);
    assert.ok(renderedText.includes(hexText('N602AB')));
    assert.ok(ellipseCenters(renderedText).some((e) => Math.abs(e.cx - 310) < 0.2));

    // Editing an active form directly is blocked (409 form_active_readonly); copy to draft first (#66)
    const directActivePut = await adminC.put('/api/admin/forms/tech-log-form1', { def: (await (await adminC.get('/api/admin/forms/tech-log-form1')).json()).def });
    assert.equal(directActivePut.status, 409);
    assert.equal((await directActivePut.json()).code, 'form_active_readonly');

    const copyRes = await adminC.post('/api/admin/vault/forms/tech-log-form1/copy', {});
    assert.equal(copyRes.status, 201);
    const { draftId } = await copyRes.json();

    // Lossless round-trip on copied tech-log-form1 draft
    const f1Res = await adminC.get(`/api/admin/forms/${draftId}`);
    assert.equal(f1Res.status, 200);
    const f1Orig = (await f1Res.json()).def;
    const f1Edited = structuredClone(f1Orig);
    f1Edited.serial.stamp.rect[0] += 5;
    const f1Save = await adminC.put(`/api/admin/forms/${draftId}`, { def: f1Edited });
    assert.equal(f1Save.status, 200);
    const f1SavedDef = (await f1Save.json()).def;
    assert.equal(f1SavedDef.fields.length, f1Orig.fields.length);
    assert.deepEqual(f1SavedDef.grid, f1Orig.grid);
    assert.deepEqual(f1SavedDef.sections, f1Orig.sections);
    assert.equal(f1SavedDef.serial.stamp.rect[0], f1Orig.serial.stamp.rect[0] + 5);

    // Audit chain intact with all builder mutations logged
    const chain = await repo.verifyAuditChain();
    assert.equal(chain.ok, true);
    const logs = await repo.listAudit({ entityType: 'form', limit: 50 });
    for (const action of ['form.template_uploaded', 'form.definition_saved', 'form.template_replaced']) {
      assert.ok(logs.some((e) => e.action === action), `audit log records ${action}`);
    }
  });
});

function addChoiceList(field, circle, value) {
  addChoiceOptionEllipse(field, circle, value);
  return field;
}
