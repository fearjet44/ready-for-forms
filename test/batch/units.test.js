import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { csvCell, manifestCsv } from '../../src/batch/manifest.js';
import { cleanFilename, dateTextPosition, serialStampRect, signedDate, signedFilename, validTimeZone } from '../../src/batch/pdf.js';
import {
  anchorFor,
  fromUserSpace,
  normalizePlacement,
  placementBox,
  resolveDatePageIndex,
  resolvePageIndex,
  resolvePlacementPages,
  samePlacement,
  toUserSpace,
  userRectToFractions,
  visualFrame,
} from '../../src/batch/placement.js';
import { hasCsrfHeader, sessionCookieHeader } from '../../src/auth/routes.js';
import { loadConfig } from '../../src/config.js';
import { appIconPng } from '../../src/icon.js';
import { createZipWriter } from '../../src/zip.js';
import { parseCsv, readZip } from './fixtures.js';

describe('placement', () => {
  it('validates, rounds and clamps a placement', () => {
    assert.deepEqual(normalizePlacement({ page: 0, anchor: 'end', x: 0.123456, y: 0.7, w: 0.3, h: 0.0712345 }), { page: 0, anchor: 'end', x: 0.1235, y: 0.7, w: 0.3, h: 0.0712 });
    assert.deepEqual(normalizePlacement({ page: 1, anchor: 'start', x: 0.7005, y: -0.0005, w: 0.3, h: 0.1 }), { page: 1, anchor: 'start', x: 0.7, y: 0, w: 0.3, h: 0.1 });
    for (const bad of [null, [], { page: 0, anchor: 'middle', x: 0, y: 0, w: 0.1, h: 0.1 }, { page: -1, anchor: 'end', x: 0, y: 0, w: 0.1, h: 0.1 }, { page: 0, anchor: 'end', x: '0', y: 0, w: 0.1, h: 0.1 }, { page: 0, anchor: 'end', x: 0, y: 0, w: 0.001, h: 0.1 }, { page: 0, anchor: 'end', x: 0.95, y: 0, w: 0.1, h: 0.1 }]) {
      assert.throws(() => normalizePlacement(bad), (e) => e.status === 400);
    }
  });

  it('anchors the last page from the end, other pages from the start', () => {
    assert.deepEqual(anchorFor(0, 1), { page: 0, anchor: 'end' });
    assert.deepEqual(anchorFor(1, 2), { page: 0, anchor: 'end' });
    assert.deepEqual(anchorFor(0, 2), { page: 0, anchor: 'start' });
    assert.equal(resolvePageIndex({ page: 0, anchor: 'end' }, 3), 2);
    assert.equal(resolvePageIndex({ page: 1, anchor: 'end' }, 3), 1);
    assert.equal(resolvePageIndex({ page: 5, anchor: 'end' }, 3), 0);
    assert.equal(resolvePageIndex({ page: 1, anchor: 'start' }, 3), 1);
    assert.equal(resolvePageIndex({ page: 4, anchor: 'start' }, 2), 1);
  });

  it('defaults an omitted anchor to "start" on the placement and its date box', () => {
    assert.deepEqual(
      normalizePlacement({ page: 2, x: 0.1, y: 0.2, w: 0.3, h: 0.05 }),
      { page: 2, anchor: 'start', x: 0.1, y: 0.2, w: 0.3, h: 0.05 },
    );
    assert.equal(normalizePlacement({ page: 0, anchor: null, x: 0.1, y: 0.2, w: 0.3, h: 0.05 }).anchor, 'start');
    assert.equal(normalizePlacement({ page: 0, anchor: 'end', x: 0.1, y: 0.2, w: 0.3, h: 0.05 }).anchor, 'end');
    const withDate = normalizePlacement({
      page: 2,
      x: 0.1,
      y: 0.2,
      w: 0.3,
      h: 0.05,
      date: { page: 0, x: 0.15, y: 0.1, w: 0.18, h: 0.025 },
    });
    assert.equal(withDate.anchor, 'start');
    assert.equal(withDate.date.anchor, 'start');
  });

  it('rejects anchor "end" beyond page 0 but keeps page: 0 valid (#95)', () => {
    // The footgun from #95: updating page on a last-page placement without flipping anchor.
    assert.throws(
      () => normalizePlacement({ page: 4, anchor: 'end', x: 0.1, y: 0.2, w: 0.3, h: 0.05 }),
      (e) =>
        e.status === 400 &&
        e.message === 'placement.anchor "end" only supports page: 0 (last page); use anchor: "start" for explicit 0-based page indices',
    );
    assert.doesNotThrow(() => normalizePlacement({ page: 0, anchor: 'end', x: 0.1, y: 0.2, w: 0.3, h: 0.05 }));
    assert.doesNotThrow(() => normalizePlacement({ page: 4, anchor: 'start', x: 0.1, y: 0.2, w: 0.3, h: 0.05 }));
    // The same guard applies to the companion date box.
    assert.throws(
      () =>
        normalizePlacement({
          page: 0,
          anchor: 'end',
          x: 0.1,
          y: 0.2,
          w: 0.3,
          h: 0.05,
          date: { page: 2, anchor: 'end', x: 0.15, y: 0.1, w: 0.18, h: 0.025 },
        }),
      (e) =>
        e.status === 400 &&
        e.message === 'placement.date.anchor "end" only supports page: 0 (last page); use anchor: "start" for explicit 0-based page indices',
    );
    assert.doesNotThrow(() =>
      normalizePlacement({
        page: 0,
        anchor: 'end',
        x: 0.1,
        y: 0.2,
        w: 0.3,
        h: 0.05,
        date: { page: 0, anchor: 'end', x: 0.15, y: 0.1, w: 0.18, h: 0.025 },
      }),
    );
    assert.doesNotThrow(() =>
      normalizePlacement({
        page: 0,
        anchor: 'end',
        x: 0.1,
        y: 0.2,
        w: 0.3,
        h: 0.05,
        date: { page: 2, anchor: 'start', x: 0.15, y: 0.1, w: 0.18, h: 0.025 },
      }),
    );
  });

  it('resolves the pages a placement lands on, 0-based and 1-based', () => {
    assert.equal(resolvePlacementPages(null, 6), null);
    assert.equal(resolvePlacementPages({ page: 0, anchor: 'start', x: 0.1, y: 0.2, w: 0.3, h: 0.05 }, 0), null);
    assert.equal(resolvePlacementPages({ page: 0, anchor: 'start', x: 0.1, y: 0.2, w: 0.3, h: 0.05 }, null), null);
    assert.deepEqual(
      resolvePlacementPages({ page: 4, anchor: 'start', x: 0.1, y: 0.2, w: 0.3, h: 0.05 }, 6),
      { resolvedPage: 4, resolvedPageNumber: 5 },
    );
    assert.deepEqual(
      resolvePlacementPages({ page: 0, anchor: 'end', x: 0.1, y: 0.2, w: 0.3, h: 0.05 }, 6),
      { resolvedPage: 5, resolvedPageNumber: 6 },
    );
    // An omitted anchor resolves as "start".
    assert.deepEqual(
      resolvePlacementPages({ page: 4, anchor: 'start', x: 0.1, y: 0.2, w: 0.3, h: 0.05 }, 6),
      { resolvedPage: 4, resolvedPageNumber: 5 },
    );
    assert.deepEqual(
      resolvePlacementPages(
        { page: 0, anchor: 'end', x: 0.1, y: 0.2, w: 0.3, h: 0.05, date: { page: 2, anchor: 'start', x: 0.15, y: 0.1, w: 0.18, h: 0.025 } },
        6,
      ),
      { resolvedPage: 5, resolvedPageNumber: 6, resolvedDatePage: 2, resolvedDatePageNumber: 3 },
    );
    // A date box without its own page rides on the signature page.
    assert.deepEqual(
      resolvePlacementPages(
        { page: 0, anchor: 'end', x: 0.1, y: 0.2, w: 0.3, h: 0.05, date: { x: 0.15, y: 0.1, w: 0.18, h: 0.025 } },
        6,
      ),
      { resolvedPage: 5, resolvedPageNumber: 6, resolvedDatePage: 5, resolvedDatePageNumber: 6 },
    );
    // resolvePageIndex itself keeps its legacy behavior (stored placements may still carry page > 0 with "end").
    assert.equal(resolvePageIndex({ page: 4, anchor: 'end' }, 6), 1);
    assert.equal(resolveDatePageIndex({ page: 0, anchor: 'end', date: { page: 1, anchor: 'end' } }, 6), 4);
  });

  it('maps the visual page to user space for every /Rotate', () => {
    const cropBox = { x: 10, y: 20, width: 600, height: 800 };
    const corners = (rotation) => {
      const f = visualFrame({ cropBox, rotation });
      return { size: [f.width, f.height], topRight: toUserSpace(f.matrix, [f.width, f.height]), origin: toUserSpace(f.matrix, [0, 0]) };
    };
    // Visual bottom-left / top-right corners land on the user-space corners a viewer would show there.
    assert.deepEqual(corners(0), { size: [600, 800], origin: [10, 20], topRight: [610, 820] });
    assert.deepEqual(corners(90), { size: [800, 600], origin: [610, 20], topRight: [10, 820] });
    assert.deepEqual(corners(180), { size: [600, 800], origin: [610, 820], topRight: [10, 20] });
    assert.deepEqual(corners(270), { size: [800, 600], origin: [10, 820], topRight: [610, 20] });
    assert.deepEqual(corners(-90), corners(270));
  });

  it('converts fractions (top-left origin) to a visual box and keeps the serial stamp in clear bottom-right margin', () => {
    const frame = { width: 612, height: 792 };
    assert.deepEqual(placementBox(frame, { x: 0.5, y: 0.25, w: 0.25, h: 0.125 }).map((n) => Math.round(n * 100) / 100), [306, 495, 153, 99]);
    assert.deepEqual(serialStampRect(frame), [470, 14, 124, 22]);
    // Falls back cleanly when bottom-right or bottom-center is occupied.
    assert.deepEqual(serialStampRect(frame, [[465, 10, 130, 30]]), [244, 14, 124, 22]);
    assert.deepEqual(serialStampRect(frame, [[465, 10, 130, 30], [240, 10, 130, 30]]), [72, 14, 124, 22]);
  });

  it('validates and compares optional placement.date rects and inverts user-space rects across rotations', () => {
    const withDate = normalizePlacement({
      page: 0,
      anchor: 'end',
      x: 0.156,
      y: 0.4275,
      w: 0.3758,
      h: 0.048,
      date: { x: 0.6031, y: 0.4527, w: 0.1961, h: 0.0227 },
    });
    assert.deepEqual(withDate.date, { x: 0.6031, y: 0.4527, w: 0.1961, h: 0.0227 });
    assert.equal(samePlacement(withDate, { ...withDate, date: { ...withDate.date } }), true);
    assert.equal(samePlacement(withDate, { ...withDate, date: { ...withDate.date, x: 0.5 } }), false);
    assert.equal(samePlacement(withDate, { ...withDate, date: undefined }), false);
    assert.throws(() => normalizePlacement({ page: 0, anchor: 'end', x: 0.1, y: 0.1, w: 0.2, h: 0.1, date: { x: 0.95, y: 0.1, w: 0.1, h: 0.1 } }), (e) => e.status === 400);

    const cropBox = { x: 10, y: 20, width: 600, height: 800 };
    for (const rotation of [0, 90, 180, 270]) {
      const f = visualFrame({ cropBox, rotation });
      const userPt = toUserSpace(f.matrix, [120, 340]);
      assert.deepEqual(fromUserSpace(f.matrix, userPt), [120, 340]);
      const [ux1, uy1] = toUserSpace(f.matrix, [f.width * 0.2, f.height * 0.4]);
      const [ux2, uy2] = toUserSpace(f.matrix, [f.width * 0.5, f.height * 0.55]);
      const frac = userRectToFractions(f, [ux1, uy1, ux2, uy2]);
      assert.ok(Math.abs(frac.x - 0.2) < 1e-6);
      assert.ok(Math.abs(frac.y - 0.45) < 1e-6);
      assert.ok(Math.abs(frac.w - 0.3) < 1e-6);
      assert.ok(Math.abs(frac.h - 0.15) < 1e-6);
    }
  });

  it('puts the date right of the box, or below it when there is no room', () => {
    const frame = { width: 612, height: 792 };
    assert.deepEqual(dateTextPosition(frame, [72, 150, 180, 50], 60, 10), { x: 258, y: 171.4 });
    assert.deepEqual(dateTextPosition(frame, [400, 150, 180, 50], 60, 10), { x: 400, y: 138 });
    assert.deepEqual(dateTextPosition(frame, [400, 2, 180, 50], 60, 10), { x: 400, y: 55 });
  });
});

describe('names, dates and the manifest', () => {
  it('keeps the original name and builds DA-0001_<name>.pdf', () => {
    assert.equal(cleanFilename('C:\\Users\\x\\Duty Assignment – A. Testpilot.pdf'), 'Duty Assignment – A. Testpilot.pdf');
    assert.equal(cleanFilename('a\u0000b.pdf'), 'ab.pdf');
    assert.equal(cleanFilename(''), 'document.pdf');
    assert.equal(signedFilename('DA-0001', 'Duty Assignment – A. Testpilot.PDF'), 'DA-0001_Duty Assignment – A. Testpilot.pdf');
    assert.equal(signedFilename('DA-0002', 'what: "is" <this>?.pdf'), 'DA-0002_what_ _is_ _this_.pdf');
    assert.equal(signedFilename('DA-0003', 'no extension'), 'DA-0003_no extension.pdf');
    assert.equal(signedFilename(null, 'Duty Assignment.pdf'), 'VOID_Duty Assignment.pdf');
  });

  it('dates the signature in the signer time zone', () => {
    const t = new Date('2026-11-27T03:30:00Z');
    assert.equal(signedDate(t, 'UTC'), '2026-11-27');
    assert.equal(signedDate(t, 'America/Los_Angeles'), '2026-11-26');
    assert.equal(validTimeZone('America/New_York'), true);
    assert.equal(validTimeZone('Mars/Olympus'), false);
    assert.equal(validTimeZone(''), false);
  });

  it('quotes CSV and defuses spreadsheet formulas in names', () => {
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell('a,b "c"'), '"a,b ""c"""');
    assert.equal(csvCell('=HYPERLINK("x")', { text: true }), `"'=HYPERLINK(""x"")"`);
    assert.equal(csvCell('-5', { text: false }), '-5');
    const csv = manifestCsv(
      [
        { id: 1, position: 1, status: 'signed', serial: 'DA-0001', filename: 'A.pdf', originalSha256: 'a', signedSha256: 'b', signerName: 'A. Testpilot', signedAt: '2026-11-26T15:20:31.456Z' },
        { id: 2, position: 2, status: 'pending', serial: null, filename: '+B.pdf', originalSha256: 'c' },
        { id: 3, position: 3, status: 'signed', serial: null, filename: 'C.pdf', originalSha256: 'd', signedSha256: 'e', signerName: 'A. Testpilot', signedAt: '2026-11-26T15:25:00.000Z' },
      ],
      new Map([[2, ['DA-0002']], [3, ['DA-0003']]]),
    );
    assert.ok(csv.startsWith('\uFEFFposition,serial,status,note,original_filename,original_sha256,signed_filename,signed_sha256,signer,signed_at_utc,voided_serials\r\n'));
    assert.deepEqual(parseCsv(csv), [
      { position: '1', serial: 'DA-0001', status: 'signed', note: '', original_filename: 'A.pdf', original_sha256: 'a', signed_filename: 'DA-0001_A.pdf', signed_sha256: 'b', signer: 'A. Testpilot', signed_at_utc: '2026-11-26T15:20:31Z', voided_serials: '' },
      { position: '2', serial: '', status: 'unsigned', note: 'not signed', original_filename: "'+B.pdf", original_sha256: 'c', signed_filename: '', signed_sha256: '', signer: '', signed_at_utc: '', voided_serials: 'DA-0002' },
      { position: '3', serial: '', status: 'void', note: 'serial voided', original_filename: 'C.pdf', original_sha256: 'd', signed_filename: 'VOID_C.pdf', signed_sha256: 'e', signer: 'A. Testpilot', signed_at_utc: '2026-11-26T15:25:00Z', voided_serials: 'DA-0003' },
    ]);
  });
});

describe('zip writer', () => {
  it('round-trips deflated and stored entries with UTF-8 names', () => {
    const zip = createZipWriter();
    const text = Buffer.from('hello '.repeat(500));
    const random = Buffer.from(Array.from({ length: 2000 }, (_, i) => (i * 7919) % 251));
    const bytes = Buffer.concat([zip.file('DA-0001_Ünïcode – letter.pdf', text), zip.file('manifest.csv', random), zip.end()]);
    const entries = readZip(bytes);
    assert.deepEqual(entries.map((e) => e.name), ['DA-0001_Ünïcode – letter.pdf', 'manifest.csv']);
    assert.deepEqual(entries[0].data, text);
    assert.deepEqual(entries[1].data, random);
    assert.ok(bytes.length < text.length, 'text is deflated');
  });
});

describe('auth route helpers', () => {
  it('checks CSRF headers and builds Secure session cookies when behind TLS', () => {
    assert.equal(hasCsrfHeader({ headers: { 'x-r4f-csrf': '1' } }), true);
    assert.equal(hasCsrfHeader({ headers: { 'x-r4f-batch': '1' } }), false);
    assert.equal(hasCsrfHeader({ headers: { 'x-r4f-batch': '1' } }, { allowLegacyBatch: true }), true);
    const tlsReq = { socket: { encrypted: false }, headers: { 'x-forwarded-proto': 'https' } };
    const plainReq = { socket: { encrypted: false }, headers: {} };
    assert.match(sessionCookieHeader(tlsReq, loadConfig({}), 'tok', 60), /HttpOnly; SameSite=Lax; Max-Age=60; Secure$/);
    assert.match(sessionCookieHeader(plainReq, loadConfig({ COOKIE_SECURE: 'true' }), 'tok', 60), /; Secure$/);
    assert.doesNotMatch(sessionCookieHeader(tlsReq, loadConfig({ COOKIE_SECURE: 'false' }), 'tok', 60), /; Secure/);
  });
});

describe('home-screen icon', () => {
  it('is a 180x180 PNG generated in code', () => {
    const png = appIconPng();
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [180, 180]);
  });
});
