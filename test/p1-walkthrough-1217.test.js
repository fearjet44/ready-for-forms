import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { detectSignaturePlacement, findDateAnchor, findSignatureAnchor } from '../src/batch/detect.js';
import { stampDocument } from '../src/batch/pdf.js';
import { placementBox } from '../src/batch/placement.js';
import { shouldShowCrewRosterCard } from '../public/configure/configure-logic.js';
import {
  CURRENT_SIGNATURE_VALUE,
  NEW_SIGNATURE_VALUE,
  resolveStep2SignatureSelection,
  step2SignatureStatus,
} from '../public/batch/logic.js';
import { decodePngDataUrl } from '../src/forms/values.js';
import { fakeSignaturePng } from './fixtures/values.js';

const LETTER = { width: 612, height: 792 };
const pub = (rel) => readFileSync(new URL('../public/' + rel, import.meta.url), 'utf8');
const sigPng = () => decodePngDataUrl(fakeSignaturePng());

async function makePdf(drawFn) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage([LETTER.width, LETTER.height]);
  await drawFn(page, { font, bold });
  return Buffer.from(await doc.save());
}

describe('P1 Walkthrough Bug Fixes (#87, #88, #89)', () => {
  describe('#87 Two-column auto-placement keeps date inside left signer column', () => {
    it('places date on left column Date line >90pt below Signature in a borderless two-column layout', async () => {
      const pdf = await makePdf((page, { font, bold }) => {
        page.drawText('LEFT SIGNER', { x: 72, y: 400, size: 10, font: bold });
        page.drawText('Signature', { x: 72, y: 340, size: 9, font });
        page.drawText('Jordan Example', { x: 72, y: 295, size: 9, font });
        page.drawText('Chief Pilot', { x: 72, y: 280, size: 9, font });
        page.drawLine({ start: { x: 72, y: 218 }, end: { x: 260, y: 218 }, thickness: 0.7 });
        page.drawText('Date', { x: 72, y: 208, size: 9, font });

        page.drawText('RIGHT SIGNER', { x: 330, y: 400, size: 10, font: bold });
        page.drawText('Signature', { x: 330, y: 340, size: 9, font });
        page.drawText('Taylor Example', { x: 330, y: 295, size: 9, font });
        page.drawText('Director of Operations', { x: 330, y: 280, size: 9, font });
        page.drawLine({ start: { x: 330, y: 218 }, end: { x: 520, y: 218 }, thickness: 0.7 });
        page.drawText('Date', { x: 330, y: 208, size: 9, font });
      });

      const placement = await detectSignaturePlacement(pdf);
      assert.ok(placement, 'detected placement');
      const [sx, , sw] = placementBox(LETTER, placement);
      assert.ok(sx >= 70 && sx + sw <= 318, `signature [${sx}, ${sx + sw}] stays in left column (<= 318)`);

      assert.ok(placement.date, 'detected left column date anchor > 90pt below signature');
      const [dx, dy, dw] = placementBox(LETTER, placement.date);
      assert.ok(dx >= 70 && dx + dw <= 318, `date [${dx}, ${dx + dw}] stays in left column (<= 318)`);
      assert.ok(Math.abs(dy - 216) < 8, `date lands on lower left Date line (got y=${dy})`);
    });

    it('detects and clamps long inline Date underscore labels (>24 chars) inside left column', async () => {
      const pdf = await makePdf((page, { font }) => {
        page.drawText('Signature: ______________________', { x: 72, y: 320, size: 9, font });
        page.drawText('Date: ___________________________', { x: 72, y: 250, size: 9, font });

        page.drawText('Signature: ______________________', { x: 330, y: 320, size: 9, font });
        page.drawText('Date: ___________________________', { x: 330, y: 250, size: 9, font });
      });

      const placement = await detectSignaturePlacement(pdf);
      assert.ok(placement?.date, 'detected long inline Date label');
      const [dx, dy, dw] = placementBox(LETTER, placement.date);
      assert.ok(dx >= 95 && dx + dw <= 318, `long inline date [${dx}, ${dx + dw}] stays inside left column (<= 318)`);
      assert.ok(Math.abs(dy - 248) < 6, `date aligned on Date row (got y=${dy})`);
    });

    it('places fallback date inside left column below signature when no Date label exists in two-column page', async () => {
      const pdf = await makePdf((page, { font }) => {
        page.drawText('Signature', { x: 72, y: 300, size: 9, font });
        page.drawText('Signature', { x: 330, y: 300, size: 9, font });
      });

      const placement = await detectSignaturePlacement(pdf);
      assert.ok(placement, 'detected signature');
      const [sx, sy, sw] = placementBox(LETTER, placement);
      assert.ok(sx >= 70 && sx + sw <= 318, `signature [${sx}, ${sx + sw}] inside left column`);

      assert.ok(placement.date, 'synthesized fallback date inside bounded column');
      const [dx, dy, dw, dh] = placementBox(LETTER, placement.date);
      assert.ok(dx >= 70 && dx + dw <= 318, `fallback date [${dx}, ${dx + dw}] must stay inside left column (<= 318)`);
      assert.ok(dy + dh <= sy + 2, `fallback date sits below signature box (dateTop=${dy + dh}, sigBottom=${sy})`);

      const stamped = await stampDocument(pdf, { serial: '', includeSerial: false, placement, signaturePng: sigPng(), dateText: '2026-12-17' });
      assert.ok(stamped.pdf.length > 0);
    });

    it('never picks right-column same-row Date when left column has its own Date below in borderless layout', async () => {
      const pdf = await makePdf((page, { font }) => {
        page.drawText('Signature', { x: 72, y: 320, size: 9, font });
        page.drawText('Date', { x: 72, y: 260, size: 9, font });

        page.drawText('Signature', { x: 330, y: 320, size: 9, font });
        page.drawText('Date', { x: 480, y: 320, size: 9, font });
      });

      const placement = await detectSignaturePlacement(pdf);
      assert.ok(placement?.date);
      const [dx, dy, dw] = placementBox(LETTER, placement.date);
      assert.ok(dx < 318 && dx + dw <= 318, `picked left column Date [${dx}, ${dx + dw}], not right-column x=480`);
      assert.ok(Math.abs(dy - 268) < 8, `picked lower left Date around y=268 (got y=${dy})`);
    });

    it('does not cross into a stacked lower signer Date block on a single-column page', () => {
      const segments = [
        { text: 'Chief Pilot Signature', left: 72, right: 170, baselineY: 240, top: 230, bottom: 243, fontH: 9 },
        { text: 'Signature', left: 72, right: 120, baselineY: 320, top: 310, bottom: 323, fontH: 9 },
        { text: 'Date', left: 72, right: 94, baselineY: 355, top: 345, bottom: 358, fontH: 9 },
      ];
      const sigSeg = findSignatureAnchor(segments);
      assert.equal(sigSeg.text, 'Chief Pilot Signature');
      const picked = findDateAnchor(segments, sigSeg, LETTER.width, []);
      assert.equal(picked, null, 'upper signer must not steal lower signer Date block');
    });

    it('preserves existing behavior for single-column closing-line letters without a Date label', async () => {
      const pdf = await makePdf((page, { font }) => {
        page.drawText('Please review the attached packet.', { x: 72, y: 660, size: 11, font });
        page.drawText('Sincerely,', { x: 72, y: 520, size: 11, font });
        page.drawText('Jordan Example', { x: 72, y: 455, size: 11, font });
      });

      const placement = await detectSignaturePlacement(pdf);
      assert.ok(placement);
      assert.equal(placement.date, undefined);
    });
  });

  describe('#88 Solo /configure/ hides Tech Log Crew Roster card unless Tech Log is active', () => {
    it('shows Crew Roster only when authState.features.logbook is true', () => {
      assert.equal(shouldShowCrewRosterCard(null), false);
      assert.equal(shouldShowCrewRosterCard({}), false);
      assert.equal(shouldShowCrewRosterCard({ plan: 'solo', features: { logbook: false } }), false);
      assert.equal(shouldShowCrewRosterCard({ plan: 'team', features: { logbook: false } }), false);
      assert.equal(shouldShowCrewRosterCard({ plan: 'solo', features: { logbook: true } }), true);
      assert.equal(shouldShowCrewRosterCard({ plan: 'team', features: { logbook: true } }), true);
    });

    it('defaults #crewListCard to hidden in configure/index.html and toggles via shouldShowCrewRosterCard', () => {
      const cfgHtml = pub('configure/index.html');
      const cfgJs = pub('configure/configure.js');

      assert.match(cfgHtml, /<section[^>]*id="crewListCard"[^>]*\bhidden\b/);
      assert.match(cfgHtml, /<textarea[^>]*id="crewEntries"[^>]*\bdisabled\b/);
      assert.doesNotMatch(cfgHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
      assert.match(cfgJs, /shouldShowCrewRosterCard\(authState\)/);
      assert.match(cfgJs, /\$\('crewListCard'\)\.hidden\s*=\s*!shouldShowCrewRosterCard\(authState\)/);
    });
  });

  describe('#89 Batch Step 2 status text and unique dropdown labels', () => {
    it('updates Step 2 signature status text accurately across new, saved, default, and current modes', () => {
      assert.deepEqual(
        step2SignatureStatus({
          mode: 'new',
          batch: { hasSignature: true, signerName: 'Alex Morgan' },
        }),
        { text: 'Draw or upload a new signature.', ok: false },
      );

      assert.deepEqual(
        step2SignatureStatus({
          mode: 'new',
          batch: { hasSignature: false, completedAt: '2026-12-17T12:00:00Z' },
        }),
        { text: 'No signature yet.', ok: false },
      );

      assert.deepEqual(
        step2SignatureStatus({
          mode: 'saved',
          batch: { hasSignature: true, signerName: 'Alex Morgan' },
          selectedProfile: { id: 1, name: 'Alex Morgan', isDefault: true },
          isDefaultAuto: true,
        }),
        { text: "Using Alex Morgan's default saved signature for this batch.", ok: true },
      );

      assert.deepEqual(
        step2SignatureStatus({
          mode: 'saved',
          batch: { hasSignature: true, signerName: 'Alex Morgan' },
          selectedProfile: { id: 1, name: 'Alex Morgan', isDefault: true },
        }),
        { text: "Using Alex Morgan's default saved signature for this batch.", ok: true },
      );

      assert.deepEqual(
        step2SignatureStatus({
          mode: 'saved',
          batch: { hasSignature: true, signerName: 'Alex Morgan' },
          selectedProfile: { id: 2, name: 'Alex Morgan', isDefault: false },
        }),
        { text: "Using Alex Morgan's saved signature for this batch.", ok: true },
      );

      assert.deepEqual(
        step2SignatureStatus({
          mode: 'current',
          batch: { hasSignature: true, signerName: 'One Off' },
        }),
        { text: "Using One Off's signature for this batch.", ok: true },
      );

      assert.deepEqual(
        step2SignatureStatus({
          mode: 'saved',
          batch: { hasSignature: false },
        }),
        { text: 'No signature yet.', ok: false },
      );
    });

    it('disambiguates duplicate saved signature labels without altering unique labels', () => {
      // One default + one non-default with same name are already distinct
      const defaultVsNonDefault = resolveStep2SignatureSelection({
        batch: { hasSignature: false },
        savedSigners: [
          { id: 1, name: 'Alex Morgan', hasSignature: true, isDefault: true, createdAt: '2026-12-10T10:00:00Z' },
          { id: 2, name: 'Alex Morgan', hasSignature: true, isDefault: false, createdAt: '2026-12-11T10:00:00Z' },
        ],
        defaultSignerId: 1,
      });
      assert.deepEqual(
        defaultVsNonDefault.options.map((o) => o.label),
        ['Alex Morgan (Default)', 'Alex Morgan', '<New Signature>'],
      );

      // Two non-default signatures with different dates -> YYYY-MM-DD suffix
      const diffDates = resolveStep2SignatureSelection({
        batch: { hasSignature: false },
        savedSigners: [
          { id: 10, name: 'Alex Morgan', hasSignature: true, isDefault: false, createdAt: '2026-12-10T10:00:00Z' },
          { id: 11, name: 'Alex Morgan', hasSignature: true, isDefault: false, createdAt: '2026-12-17T10:00:00Z' },
        ],
      });
      assert.deepEqual(
        diffDates.options.map((o) => o.label),
        ['Alex Morgan (2026-12-10)', 'Alex Morgan (2026-12-17)', '<New Signature>'],
      );

      // Two non-default signatures on the same date -> #id suffix
      const sameDate = resolveStep2SignatureSelection({
        batch: { hasSignature: false },
        savedSigners: [
          { id: 10, name: 'Alex Morgan', hasSignature: true, isDefault: false, createdAt: '2026-12-17T08:00:00Z' },
          { id: 11, name: 'Alex Morgan', hasSignature: true, isDefault: false, createdAt: '2026-12-17T09:00:00Z' },
        ],
      });
      assert.deepEqual(
        sameDate.options.map((o) => o.label),
        ['Alex Morgan (2026-12-17) (#10)', 'Alex Morgan (2026-12-17) (#11)', '<New Signature>'],
      );

      // Missing timestamps -> #id suffix
      const noDates = resolveStep2SignatureSelection({
        batch: { hasSignature: false },
        savedSigners: [
          { id: 21, name: 'Alex Morgan', hasSignature: true, isDefault: false },
          { id: 22, name: 'Alex Morgan', hasSignature: true, isDefault: false },
        ],
      });
      assert.deepEqual(
        noDates.options.map((o) => o.label),
        ['Alex Morgan (#21)', 'Alex Morgan (#22)', '<New Signature>'],
      );

      // Collisions against <New Signature>, (Default), and (Current batch)
      const collisions = resolveStep2SignatureSelection({
        batch: { hasSignature: true, signerProfileId: 999, signerName: 'Alex' },
        savedSigners: [
          { id: 1, name: '<New Signature>', hasSignature: true, isDefault: false },
          { id: 2, name: 'Alex (Default)', hasSignature: true, isDefault: false },
          { id: 3, name: 'Alex', hasSignature: true, isDefault: true },
          { id: 4, name: 'Alex (Current batch)', hasSignature: true, isDefault: false },
        ],
        defaultSignerId: 3,
      });
      const labels = collisions.options.map((o) => o.label);
      const norm = labels.map((l) => l.trim().toLowerCase());
      assert.equal(new Set(norm).size, labels.length, `expected unique labels, got: ${JSON.stringify(labels)}`);
      assert.equal(
        collisions.options.find((o) => o.value === NEW_SIGNATURE_VALUE)?.label,
        '<New Signature>',
      );
      assert.equal(
        collisions.options.some((o) => o.value === CURRENT_SIGNATURE_VALUE),
        true,
      );
    });
  });
});
