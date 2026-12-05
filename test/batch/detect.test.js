import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import { detectSignaturePlacement, extractPageTextBoxes } from '../../src/batch/detect.js';
import { serialStampRect, stampDocument } from '../../src/batch/pdf.js';
import { placementBox } from '../../src/batch/placement.js';
import { fakeSignaturePng } from '../fixtures/values.js';
import { decodePngDataUrl } from '../../src/forms/values.js';
import { fakeLetterPdf } from './fixtures.js';

const LETTER = { width: 612, height: 792 };
const sigPng = () => decodePngDataUrl(fakeSignaturePng());

function overlaps([ax, ay, aw, ah], [bx, by, bw, bh]) {
  return Math.min(ax + aw, bx + bw) > Math.max(ax, bx) && Math.min(ay + ah, by + bh) > Math.max(ay, by);
}

/**
 * Synthetic AB Jets letterhead duty assignment PDF (fake names & phone numbers only) matching
 * the real template geometry: letterhead at top right, prose above signature line, rule at
 * `ruleY`, "Authorized signature" + "Date signed" below the rule.
 */
async function makeSyntheticLetterheadPdf({ pages = 1, ruleY = 415.35, belowDate = false, inline = false } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([LETTER.width, LETTER.height]);
    if (i === 0) {
      page.drawText('2934 Fake Street', { x: 303.3, y: 761.3, size: 9, font });
      page.drawText('800-555-0100', { x: 522.6, y: 773.8, size: 9, font });
      page.drawText('901-555-0146, Memphis', { x: 481, y: 764.3, size: 9, font });
      page.drawText('615-555-0130, Nashville', { x: 481, y: 754.8, size: 9, font });
      page.drawText('901-555-0101, FAX', { x: 500, y: 745.3, size: 9, font });
      page.drawText('DUTY ASSIGNMENT', { x: 90.1, y: 669.8, size: 16, font: bold });
      page.drawText('Crewmember:', { x: 95.5, y: 611.4, size: 9.5, font });
      page.drawText('A. Testpilot', { x: 246.7, y: 611.4, size: 9.5, font });
    }
    if (i === pages - 1) {
      page.drawText('Chief Pilot or Director of Operations signature and date make this the assignment of record.', {
        x: 90.1,
        y: ruleY + 45.35,
        size: 9,
        font,
        color: rgb(0.2, 0.2, 0.2),
      });
      if (inline) {
        page.drawText('Signature: __________________________', { x: 95.5, y: ruleY, size: 9, font });
        page.drawText('Date: ____________', { x: 369.1, y: ruleY, size: 9, font });
      } else {
        page.drawLine({ start: { x: 90, y: ruleY }, end: { x: 522, y: ruleY }, thickness: 0.7 });
        page.drawText('Authorized signature', { x: 95.5, y: ruleY - 8.65, size: 8, font });
        if (belowDate) {
          page.drawLine({ start: { x: 90, y: ruleY - 46 }, end: { x: 260, y: ruleY - 46 }, thickness: 0.7 });
          page.drawText('Date', { x: 95.5, y: ruleY - 54.65, size: 8, font });
        } else {
          page.drawText('Date signed', { x: 369.1, y: ruleY - 8.65, size: 8, font });
        }
      }
    }
  }
  return Buffer.from(await doc.save());
}

describe('batch placement detection & clear-space stamping', () => {
  it('places signature on Authorized signature rule, places date above Date signed, and ignores prose', async () => {
    const pdf = await makeSyntheticLetterheadPdf({ ruleY: 415.35 });
    const placement = await detectSignaturePlacement(pdf);
    assert.ok(placement, 'detected placement');
    assert.equal(placement.anchor, 'end');
    assert.equal(placement.page, 0);

    const [sx, sy, sw, sh] = placementBox(LETTER, placement);
    assert.ok(Math.abs(sx - 95.5) < 2, `sig x near 95.5 (got ${sx})`);
    assert.ok(Math.abs(sy - 415.35) < 3, `sig bottom near rule 415.35 (got ${sy})`);
    assert.ok(sy + sh < 458, `sig top ${sy + sh} stays below prose at 460.7`);
    assert.ok(sw >= 180 && sx + sw < 369.1, `sig width ${sw} stays clear of Date signed`);

    assert.ok(placement.date, 'detected companion date rect');
    const [dx, dy, dw, dh] = placementBox(LETTER, placement.date);
    assert.ok(Math.abs(dx - 369.1) < 2, `date x near 369.1 (got ${dx})`);
    assert.ok(Math.abs(dy - 415.35) < 3, `date bottom near rule 415.35 (got ${dy})`);
    assert.ok(dw >= 80 && dh >= 16);

    const stamped = await stampDocument(pdf, { serial: 'DA-0001', placement, signaturePng: sigPng(), dateText: '2026-12-05' });
    const textBoxes = await extractPageTextBoxes(pdf, 0);
    for (const box of textBoxes) {
      assert.equal(overlaps(stamped.serialRect, box), false, `serial stamp ${stamped.serialRect} overlaps text box ${box}`);
    }
    assert.deepEqual(stamped.serialRect, serialStampRect(LETTER));
    assert.ok(stamped.serialRect[1] < 50, 'serial stamp lands in bottom margin');
  });

  it('tracks shifted signature rules rather than using a fixed offset', async () => {
    const lowPdf = await makeSyntheticLetterheadPdf({ ruleY: 300 });
    const placement = await detectSignaturePlacement(lowPdf);
    assert.ok(placement);
    const [, sy] = placementBox(LETTER, placement);
    assert.ok(Math.abs(sy - 300) < 3, `shifted rule detected at y≈300 (got ${sy})`);
  });

  it('detects Date below Authorized signature, inline underscores, and last-page multi-page anchors', async () => {
    const belowPdf = await makeSyntheticLetterheadPdf({ belowDate: true });
    const below = await detectSignaturePlacement(belowPdf);
    assert.ok(below?.date);
    const [, by] = placementBox(LETTER, below.date);
    assert.ok(Math.abs(by - (415.35 - 46)) < 3, `date below signature landed on lower line (got ${by})`);

    const inlinePdf = await makeSyntheticLetterheadPdf({ ruleY: 250, inline: true });
    const inl = await detectSignaturePlacement(inlinePdf);
    assert.ok(inl?.date);
    const [ix, iy] = placementBox(LETTER, inl);
    const [idx, idy] = placementBox(LETTER, inl.date);
    assert.ok(ix > 130 && ix < 190 && Math.abs(iy - 248) < 4, `inline signature box (${ix}, ${iy})`);
    assert.ok(idx > 385 && Math.abs(idy - 248) < 4, `inline date box (${idx}, ${idy})`);

    const twoPage = await makeSyntheticLetterheadPdf({ pages: 2, ruleY: 360 });
    const mp = await detectSignaturePlacement(twoPage);
    assert.deepEqual({ page: mp.page, anchor: mp.anchor }, { page: 0, anchor: 'end' });
  });

  it('detects AcroForm signature and date widgets including rotated pages', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.setRotation(degrees(90));
    const form = doc.getForm();
    const sig = form.createTextField('Authorized Signature');
    sig.addToPage(page, { x: 100, y: 200, width: 180, height: 40 });
    const dt = form.createTextField('Signature Date');
    dt.addToPage(page, { x: 100, y: 420, width: 100, height: 22 });
    const pdf = Buffer.from(await doc.save());

    const placement = await detectSignaturePlacement(pdf);
    assert.ok(placement);
    assert.ok(placement.date);
    const rotatedFrame = { width: 792, height: 612 };
    const [sx, sy, sw, sh] = placementBox(rotatedFrame, placement);
    // For /Rotate 90 on 612x792: visual (u, v) = (y, 612 - x) -> x_vis = [200..240], y_vis = [332..512]
    assert.ok(Math.abs(sx - 200) < 2 && Math.abs(sw - 40) < 2, `rotated sig x/w (${sx}, ${sw})`);
    assert.ok(Math.abs(sy - 332) < 2 && Math.abs(sh - 180) < 2, `rotated sig y/h (${sy}, ${sh})`);
  });

  it('returns null when a PDF has no signature field or anchor label (generic fixture)', async () => {
    assert.equal(await detectSignaturePlacement(await fakeLetterPdf()), null);
  });

  it('moves the serial stamp to another margin slot if bottom-right has text', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([LETTER.width, LETTER.height]);
    page.drawText('Footer right-side text', { x: 475, y: 18, size: 10, font });
    const pdf = Buffer.from(await doc.save());

    const stamped = await stampDocument(pdf, { serial: 'DA-0002' });
    const textBoxes = await extractPageTextBoxes(pdf, 0);
    assert.equal(overlaps(stamped.serialRect, textBoxes[0]), false);
    assert.deepEqual(stamped.serialRect, [244, 14, 124, 22]);
  });
});
