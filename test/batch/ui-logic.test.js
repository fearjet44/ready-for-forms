import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_PLACEMENT,
  MIN_BOX,
  anchorFor,
  clampBox,
  moveBox,
  nextIndex,
  obviousNonPdf,
  pageOf,
  placeBoxAt,
  placementOnPage,
  prevIndex,
  progressText,
  resizeBox,
  sameBox,
  showDoneButton,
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

  it('strips auto-detected date box on manual drag/tap/resize/page-change and compares date in sameBox', () => {
    const detected = {
      ...DEFAULT_PLACEMENT,
      date: { x: 0.6, y: 0.45, w: 0.2, h: 0.025 },
    };
    assert.equal(sameBox(detected, { ...detected, date: { ...detected.date } }), true);
    assert.equal(sameBox(detected, DEFAULT_PLACEMENT), false);
    assert.equal(sameBox(detected, { ...detected, date: { ...detected.date, x: 0.55 } }), false);
    assert.equal(moveBox(detected, 0.05, 0.02).date, undefined);
    assert.equal(placeBoxAt(detected, 0.5, 0.5).date, undefined);
    assert.equal(resizeBox(detected, 0.6, 0.9).date, undefined);
    assert.equal(placementOnPage(detected, 0, 2).date, undefined);
  });

  it('batch HTML exposes the Done button, signature file input, and separate date overlay', () => {
    const html = readFileSync(new URL('../../public/batch/index.html', import.meta.url), 'utf8');
    assert.match(html, /id="qDone"/);
    assert.match(html, /id="sigFile"/);
    assert.match(html, /id="uploadSig"/);
    assert.match(html, /<span id="boxDate" class="sigdate"/);
  });
});
