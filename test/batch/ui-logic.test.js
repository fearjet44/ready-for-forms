import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
} from '../../public/batch/logic.js';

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
});
