import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_PLACEMENT,
  MAX_COSIGNERS,
  MIN_BOX,
  MIN_DATE_H,
  MIN_DATE_W,
  anchorFor,
  attachDate,
  clampBox,
  cosignerOnPage,
  datePageOf,
  defaultDateBox,
  detachDate,
  documentStatusText,
  isDocDone,
  isHeld,
  isRouting,
  moveBox,
  moveDateBox,
  newCosigner,
  nextIndex,
  obviousNonPdf,
  pageOf,
  placeBoxAt,
  placementOnPage,
  prevIndex,
  progressText,
  resizeBox,
  resizeDateBox,
  sameBox,
  showDoneButton,
  signerStatusLabel,
  signerStatusPill,
  validateCosigners,
} from '../../public/batch/logic.js';
import { dataUrlByteLength, fitSignatureSize, isSupportedSignatureFile } from '../../public/sig-image.js';

describe('batch queue logic', () => {
  it('keeps a dragged or tapped box on the page', () => {
    const box = { ...DEFAULT_PLACEMENT };
    assert.equal(moveBox(box, 5, 5).x + box.w, 1);
    assert.equal(moveBox(box, -5, 0).x, 0);
    const tapped = placeBoxAt(box, 0.5, 0.5);
    assert.ok(Math.abs(tapped.x + tapped.w / 2 - 0.5) < 1e-9);
    assert.equal(tapped.anchor, 'end');
    const grown = resizeBox(box, 2, 2);
    assert.equal(grown.w, 1 - box.x);
    assert.ok(clampBox({ x: 0, y: 0, w: 0.001, h: 0.001 }).w >= MIN_BOX);
  });

  it('puts the last page of any letter on the same anchor', () => {
    assert.deepEqual(anchorFor(0, 1), { page: 0, anchor: 'end' });
    assert.deepEqual(anchorFor(2, 3), { page: 0, anchor: 'end' });
    assert.deepEqual(anchorFor(0, 3), { page: 0, anchor: 'start' });
    const placed = placementOnPage(DEFAULT_PLACEMENT, 0, 3);
    assert.equal(pageOf(placed, 3), 0);
    assert.equal(pageOf(DEFAULT_PLACEMENT, 1), 0);
    assert.equal(pageOf(DEFAULT_PLACEMENT, 4), 3);
    assert.equal(sameBox(DEFAULT_PLACEMENT, { ...DEFAULT_PLACEMENT }), true);
    assert.equal(sameBox(DEFAULT_PLACEMENT, null), false);
  });

  it('numbers the queue from 1 and steps one document at a time', () => {
    assert.equal(progressText(6, 23), '7 of 23');
    const docs = [{}, {}, {}];
    assert.equal(nextIndex(docs, 1), 2);
    assert.equal(nextIndex(docs, 2), -1);
    assert.equal(prevIndex(0), -1);
    assert.equal(prevIndex(2), 1);
  });

  it('tells the signer to export Word files to PDF, and lets PDFs through', () => {
    assert.match(obviousNonPdf({ name: 'Duty Assignment - A. Testpilot.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), /Export it to PDF first \(in Word: File > Save As > PDF\)/);
    assert.match(obviousNonPdf({ name: 'Letter.doc', type: '' }), /Word or other document file/);
    assert.match(obviousNonPdf({ name: 'notes.txt', type: 'text/plain' }), /is not a PDF/);
    assert.equal(obviousNonPdf({ name: 'Letter.PDF', type: '' }), '');
    assert.equal(obviousNonPdf({ name: 'no-extension', type: 'application/pdf' }), '');
  });

  it('shows Done when the last (or all) batch document is signed', () => {
    assert.equal(showDoneButton([{ status: 'pending' }], 0), false);
    assert.equal(showDoneButton([{ status: 'signed' }, { status: 'pending' }], 0), false);
    assert.equal(showDoneButton([{ status: 'signed' }, { status: 'signed' }], 1), true);
    assert.equal(showDoneButton([{ status: 'signed' }, { status: 'skipped' }], 0), true);
    assert.equal(showDoneButton([{ status: 'pending' }, { status: 'signed' }], 1), true);
    assert.equal(showDoneButton([], 0), false);
  });

  it('validates supported signature image files, fits dimensions without upscaling, and measures data URLs', () => {
    assert.equal(isSupportedSignatureFile({ name: 'sig.png', type: 'image/png' }), true);
    assert.equal(isSupportedSignatureFile({ name: 'sig.JPG', type: '' }), true);
    assert.equal(isSupportedSignatureFile({ name: 'sig.webp', type: 'image/webp' }), true);
    assert.equal(isSupportedSignatureFile({ name: 'sig.gif', type: 'image/gif' }), true);
    assert.equal(isSupportedSignatureFile({ name: 'doc.pdf', type: 'application/pdf' }), false);
    assert.equal(isSupportedSignatureFile(null), false);

    assert.deepEqual(fitSignatureSize(300, 100), { width: 300, height: 100 });
    assert.deepEqual(fitSignatureSize(1800, 600), { width: 900, height: 300 });
    assert.deepEqual(fitSignatureSize(1200, 800), { width: 480, height: 320 });
    assert.equal(fitSignatureSize(0, 100), null);

    // "hello" base64 = "aGVsbG8=" -> 5 bytes
    assert.equal(dataUrlByteLength('data:image/png;base64,aGVsbG8='), 5);
    assert.equal(dataUrlByteLength('not-a-data-url'), 0);
  });

  it('keeps a separate Date Signed field in place when the signature box is dragged, tapped, resized or moved to another page (#96)', () => {
    const detected = {
      ...DEFAULT_PLACEMENT,
      date: { x: 0.2155, y: 0.2709, w: 0.3, h: 0.0227 },
    };
    assert.equal(sameBox(detected, { ...detected, date: { ...detected.date } }), true);
    assert.equal(sameBox(detected, DEFAULT_PLACEMENT), false);
    assert.equal(sameBox(detected, { ...detected, date: { ...detected.date, x: 0.55 } }), false);
    assert.deepEqual(moveBox(detected, 0.05, 0.02).date, detected.date);
    assert.deepEqual(placeBoxAt(detected, 0.5, 0.5).date, detected.date);
    assert.deepEqual(resizeBox(detected, 0.6, 0.9).date, detected.date);

    // Moving the signature to page 1 of 2 pins the date to the page it was on (the last page).
    const moved = placementOnPage(detected, 0, 2);
    assert.equal(pageOf(moved, 2), 0);
    assert.deepEqual(moved.date, { ...detected.date, page: 0, anchor: 'end' });
    assert.equal(datePageOf(moved, 2), 1);
    // Retargeting onto the same page leaves an unpinned date unpinned.
    assert.deepEqual(placementOnPage(detected, 1, 2).date, detected.date);
    // A date already pinned to a page keeps its pin.
    const pinned = { ...DEFAULT_PLACEMENT, date: { ...detected.date, page: 0, anchor: 'start' } };
    assert.deepEqual(placementOnPage(pinned, 1, 3).date, pinned.date);
  });

  it('drags, resizes, detaches and re-attaches the Date Signed field independently (#96)', () => {
    const sig = { ...DEFAULT_PLACEMENT };
    const detached = detachDate(sig, 0, 1);
    assert.ok(detached.date, 'detaching creates a Date Signed field');
    assert.equal(detached.date.page, undefined, 'same-page date stays unpinned');
    assert.deepEqual({ x: detached.x, y: detached.y, w: detached.w, h: detached.h }, { x: sig.x, y: sig.y, w: sig.w, h: sig.h });
    assert.equal(detachDate(detached, 0, 1), detached, 'detaching twice is a no-op');
    // Detaching while viewing another page puts the field on that page.
    const otherPage = detachDate(sig, 0, 3);
    assert.deepEqual({ page: otherPage.date.page, anchor: otherPage.date.anchor }, { page: 0, anchor: 'start' });

    const moved = moveDateBox(detached, -0.1, -0.5);
    assert.deepEqual({ x: moved.x, y: moved.y }, { x: sig.x, y: sig.y }, 'signature box is untouched');
    assert.ok(Math.abs(moved.date.x - (detached.date.x - 0.1)) < 1e-9);
    assert.equal(moveDateBox(detached, 5, 5).date.x + moveDateBox(detached, 5, 5).date.w, 1, 'date stays on the page');
    assert.deepEqual(moveDateBox(otherPage, 0.01, 0).date.anchor, 'start', 'moving keeps the date page anchor');

    const resized = resizeDateBox(detached, detached.date.x + 0.3, detached.date.y + 0.05);
    assert.ok(Math.abs(resized.date.w - 0.3) < 1e-9);
    assert.ok(resizeDateBox(detached, 0, 0).date.w >= MIN_DATE_W);
    assert.ok(resizeDateBox(detached, 0, 0).date.h >= MIN_DATE_H);

    assert.equal(attachDate(detached).date, undefined);
    assert.equal(attachDate(sig), sig);
    assert.equal(moveDateBox(sig, 0.1, 0.1), sig, 'no date field: nothing to move');
    const box = defaultDateBox(sig);
    assert.ok(box.x >= sig.x + sig.w, 'default date sits right of the signature box');
  });

  it('builds, moves and validates co-signer fields, and labels routed documents (#97)', () => {
    const c = newCosigner(2, 3, 0);
    assert.deepEqual({ page: c.placement.page, anchor: c.placement.anchor }, { page: 0, anchor: 'end' });
    assert.ok(c.placement.date, 'co-signers get a Date Signed field by default');
    const onFirst = cosignerOnPage(c, 0, 3);
    assert.deepEqual({ page: onFirst.placement.page, anchor: onFirst.placement.anchor }, { page: 0, anchor: 'start' });
    assert.equal(onFirst.placement.date.page, undefined);

    assert.equal(validateCosigners([]).ok, true);
    const bad = validateCosigners([{ name: 'J', email: 'nope', placement: null }]);
    assert.equal(bad.ok, false);
    assert.equal(bad.problems.length, 3);
    const dup = validateCosigners([
      { ...c, name: 'Jane Doe', email: 'jane@example.com' },
      { ...c, name: 'Jane Again', email: 'JANE@example.com' },
    ]);
    assert.equal(dup.ok, false);
    assert.match(dup.problems[0], /already a co-signer/);
    const good = validateCosigners([{ ...c, name: '  Jane Doe ', email: ' jane@example.com ' }]);
    assert.equal(good.ok, true);
    assert.equal(good.value[0].name, 'Jane Doe');
    assert.equal(validateCosigners(Array.from({ length: MAX_COSIGNERS + 1 }, (_, i) => ({ ...c, name: `Signer ${i}`, email: `s${i}@example.com` }))).ok, false);

    assert.equal(signerStatusLabel('pending'), 'Link sent');
    assert.equal(signerStatusPill('signed'), 'green');
    assert.equal(signerStatusLabel('bogus'), 'Unknown');

    const routed = { status: 'pending', routingStatus: 'in_progress', awaitingSigner: 'Jane Doe' };
    assert.equal(isRouting(routed), true);
    assert.equal(isDocDone(routed), true);
    assert.equal(documentStatusText(routed), 'Awaiting Jane Doe');
    assert.equal(documentStatusText({ status: 'signed', serial: 'DA-0007' }), 'DA-0007');
    assert.equal(isRouting({ status: 'signed', routingStatus: 'completed' }), false);
    assert.equal(showDoneButton([{ status: 'signed' }, routed], 1), true);
    assert.equal(showDoneButton([routed, { status: 'pending' }], 0), false);
    const held = { status: 'pending', routingStatus: 'held' };
    assert.equal(isHeld(held), true);
    assert.equal(isDocDone(held), false);
    assert.equal(documentStatusText(held), 'Signed — send or finish');
  });

  it('batch HTML exposes the Done button, signature file input, and an independently draggable Date Signed field', () => {
    const html = readFileSync(new URL('../../public/batch/index.html', import.meta.url), 'utf8');
    assert.match(html, /id="qDone"/);
    assert.match(html, /id="sigFile"/);
    assert.match(html, /id="uploadSig"/);
    assert.match(html, /<div id="boxDate" class="sigdate"/);
    assert.match(html, /id="dateHandle"/);
    assert.match(html, /id="dateToggle"/);
    assert.match(html, /id="cosignersBtn"/);
    assert.match(html, /id="signHold"/);
    assert.match(html, /id="sendCosigners"/);
    const js = readFileSync(new URL('../../public/batch/batch.js', import.meta.url), 'utf8');
    assert.match(js, /\$\('boxDate'\)\.addEventListener\('pointerdown'/);
    assert.match(js, /\$\('dateHandle'\)\.addEventListener\('pointerdown'/);
  });

  it('guest co-signer page stays isolated from the workspace shell', () => {
    const html = readFileSync(new URL('../../public/guest-batch.html', import.meta.url), 'utf8');
    const js = readFileSync(new URL('../../public/guest-batch.js', import.meta.url), 'utf8');
    assert.doesNotMatch(html, /auth\.js|\/records\/|\/vault\/|\/admin\/|\/login\.html/);
    assert.doesNotMatch(js, /auth\.js|\/records\/|\/vault\/|\/admin\/|\/login\.html/);
    assert.match(html, /id="guestPad"/);
    assert.match(js, /\/api\/guest-batch\//);
  });
});
