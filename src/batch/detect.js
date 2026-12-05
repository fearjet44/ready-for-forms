import { PDFDocument, PDFName } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { anchorFor, normalizePlacement, userRectToFractions, visualFrame } from './placement.js';

const STANDARD_FONT_DATA_URL = new URL('../../node_modules/pdfjs-dist/standard_fonts/', import.meta.url).href;
const CMAP_URL = new URL('../../node_modules/pdfjs-dist/cmaps/', import.meta.url).href;

const clamp = (n, min, max) => Math.min(Math.max(n, min), max);

/** Intersect MediaBox and CropBox (falling back to CropBox if disjoint) to match what PDF viewers show. */
export function effectiveCropBox(page) {
  const crop = page.getCropBox();
  const media = page.getMediaBox();
  const x0 = Math.max(crop.x, media.x);
  const y0 = Math.max(crop.y, media.y);
  const x1 = Math.min(crop.x + crop.width, media.x + media.width);
  const y1 = Math.min(crop.y + crop.height, media.y + media.height);
  if (x1 > x0 && y1 > y0) return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  return crop;
}

const frameOf = (page) => visualFrame({ cropBox: effectiveCropBox(page), rotation: page.getRotation().angle });

async function openPdfjs(pdfBytes) {
  const task = pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    standardFontDataUrl: STANDARD_FONT_DATA_URL,
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    useSystemFonts: false,
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  const doc = await task.promise;
  return { doc, close: () => task.destroy() };
}

/** Extract visual top-left text items from a pdf.js page. */
async function pageTextItems(pdoc, pageIndex) {
  const page = await pdoc.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = [];
  for (const item of tc.items) {
    if (!item.str || !item.str.trim()) continue;
    const m = pdfjs.Util.transform(viewport.transform, item.transform);
    const fontH = Math.max(4, item.height || Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || 9);
    const width = Math.max(0, item.width || 0);
    items.push({ str: item.str, m, fontH, width });
  }
  return { viewport, items };
}

/**
 * Extract bounding boxes [x, y, w, h] (visual frame, bottom-left origin) for all non-empty text
 * items on `pageIndex` (0-based), for serial-stamp collision avoidance.
 */
export async function extractPageTextBoxes(pdfBytes, pageIndex = 0) {
  const { doc, close } = await openPdfjs(pdfBytes);
  try {
    if (pageIndex < 0 || pageIndex >= doc.numPages) return [];
    const { viewport, items } = await pageTextItems(doc, pageIndex);
    const boxes = [];
    for (const { m, fontH, width } of items) {
      if (Math.abs(m[1]) <= Math.abs(m[0]) * 0.25) {
        const left = m[0] >= 0 ? m[4] : m[4] - width;
        const top = m[5] - fontH * 0.85;
        const bottom = m[5] + fontH * 0.25;
        boxes.push([left, viewport.height - bottom, width, bottom - top]);
      } else {
        const uLen = Math.hypot(m[0], m[1]) || 1;
        const vLen = Math.hypot(m[2], m[3]) || 1;
        const ux = (m[0] / uLen) * width;
        const uy = (m[1] / uLen) * width;
        const vx = (m[2] / vLen) * fontH;
        const vy = (m[3] / vLen) * fontH;
        const xs = [m[4], m[4] + ux, m[4] + vx, m[4] + ux + vx];
        const ys = [m[5], m[5] + uy, m[5] + vy, m[5] + uy + vy];
        const left = Math.min(...xs);
        const right = Math.max(...xs);
        const top = Math.min(...ys);
        const bottom = Math.max(...ys);
        boxes.push([left, viewport.height - bottom, right - left, bottom - top]);
      }
    }
    return boxes;
  } finally {
    await close().catch(() => {});
  }
}

function widgetPageIndex(doc, widget) {
  const pages = doc.getPages();
  const pageRef = widget.P?.();
  if (pageRef) {
    const idx = pages.findIndex((p) => p.ref === pageRef);
    if (idx >= 0) return idx;
  }
  for (let i = 0; i < pages.length; i++) {
    const annots = pages[i].node.Annots();
    if (!annots) continue;
    for (let j = 0; j < annots.size(); j++) {
      if (doc.context.lookup(annots.get(j)) === widget.dict) return i;
    }
  }
  return 0;
}

function isSignatureField(field) {
  if (field.constructor?.name === 'PDFSignature') return true;
  if (field.acroField?.dict?.get?.(PDFName.of('FT')) === PDFName.of('Sig')) return true;
  const name = field.getName() || '';
  return /\bsig(?:nature)?\b/i.test(name) && !/date/i.test(name);
}

function detectAcroFormPlacement(doc) {
  let fields;
  try {
    fields = doc.getForm().getFields();
  } catch {
    return null;
  }
  if (!fields.length) return null;

  const pages = doc.getPages();
  const frames = pages.map(frameOf);
  const sigCandidates = [];

  for (const field of fields) {
    if (!isSignatureField(field)) continue;
    for (const widget of field.acroField.getWidgets()) {
      const r = widget.getRectangle();
      if (!r || r.width <= 0 || r.height <= 0) continue;
      const pageIndex = widgetPageIndex(doc, widget);
      const frac = userRectToFractions(frames[pageIndex], [r.x, r.y, r.x + r.width, r.y + r.height]);
      sigCandidates.push({ pageIndex, frac, frame: frames[pageIndex] });
    }
  }
  if (!sigCandidates.length) return null;

  sigCandidates.sort((a, b) => b.pageIndex - a.pageIndex || b.frac.y - a.frac.y);
  const bestSig = sigCandidates[0];

  const dateCandidates = [];
  for (const field of fields) {
    const name = field.getName() || '';
    if (!/date/i.test(name)) continue;
    for (const widget of field.acroField.getWidgets()) {
      const r = widget.getRectangle();
      if (!r || r.width <= 0 || r.height <= 0) continue;
      const pageIndex = widgetPageIndex(doc, widget);
      if (pageIndex !== bestSig.pageIndex) continue;
      const frac = userRectToFractions(frames[pageIndex], [r.x, r.y, r.x + r.width, r.y + r.height]);
      const sigRelated = /sig.*date|date.*sig|signed/i.test(name) ? 0 : 1;
      const dist = Math.hypot(frac.x - bestSig.frac.x, frac.y - bestSig.frac.y);
      dateCandidates.push({ frac, sigRelated, dist });
    }
  }
  dateCandidates.sort((a, b) => a.sigRelated - b.sigRelated || a.dist - b.dist);

  return normalizePlacement({
    ...anchorFor(bestSig.pageIndex, pages.length),
    ...bestSig.frac,
    ...(dateCandidates.length ? { date: dateCandidates[0].frac } : {}),
  });
}

/** Group horizontal pdf.js text items into reading-order label segments, splitting wide column gaps. */
export function groupLabelSegments(items) {
  const horiz = [];
  for (const it of items) {
    if (it.m[0] <= 0 || Math.abs(it.m[1]) > it.m[0] * 0.25) continue;
    const left = it.m[4];
    const baselineY = it.m[5];
    const fontH = it.fontH;
    horiz.push({
      str: it.str,
      left,
      right: left + it.width,
      baselineY,
      top: baselineY - fontH * 0.85,
      bottom: baselineY + fontH * 0.25,
      fontH,
    });
  }
  horiz.sort((a, b) => a.baselineY - b.baselineY || a.left - b.left);

  const rows = [];
  for (const item of horiz) {
    const row = rows.find((r) => Math.abs(r.baselineY - item.baselineY) <= Math.max(3.5, 0.45 * Math.min(r.fontH, item.fontH)));
    if (row) {
      row.items.push(item);
      row.baselineY = (row.baselineY * (row.items.length - 1) + item.baselineY) / row.items.length;
      row.fontH = Math.min(row.fontH, item.fontH);
    } else {
      rows.push({ baselineY: item.baselineY, fontH: item.fontH, items: [item] });
    }
  }

  const segments = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.left - b.left);
    let current = null;
    for (const item of row.items) {
      if (!current) {
        current = {
          text: item.str.trimEnd(),
          left: item.left,
          right: item.right,
          baselineY: item.baselineY,
          top: item.top,
          bottom: item.bottom,
          fontH: item.fontH,
        };
        continue;
      }
      const gap = item.left - current.right;
      if (gap > Math.max(12, 1.5 * current.fontH)) {
        if (current.text.trim()) segments.push({ ...current, text: current.text.trim() });
        current = {
          text: item.str.trimEnd(),
          left: item.left,
          right: item.right,
          baselineY: item.baselineY,
          top: item.top,
          bottom: item.bottom,
          fontH: item.fontH,
        };
      } else {
        const spacer = gap > current.fontH * 0.15 && !current.text.endsWith(' ') && !item.str.startsWith(' ') ? ' ' : '';
        current.text = `${current.text}${spacer}${item.str}`;
        current.right = Math.max(current.right, item.right);
        current.top = Math.min(current.top, item.top);
        current.bottom = Math.max(current.bottom, item.bottom);
        current.fontH = Math.max(current.fontH, item.fontH);
      }
    }
    if (current && current.text.trim()) segments.push({ ...current, text: current.text.trim() });
  }
  return segments;
}

function isShortLabel(text, maxChars, maxWords) {
  if (!text || text.length > maxChars) return false;
  if (/\.\s*$/.test(text)) return false;
  const words = text.trim().split(/\s+/);
  return words.length <= maxWords;
}

const SIG_TIER_1 = [
  /^authorized\s+signature\b/i,
  /^(?:chief\s+pilot|director\s+of\s+operations|pilot|mechanic|inspector|supervisor|manager|officer|approving|signer)\s+signature\b/i,
  /^signature\s+of\b/i,
];
const SIG_TIER_2 = [/^signature\s*:?\s*_*$/i, /^signed\s+by\s*:?\s*_*$/i, /\bsignature\s*:?\s*_*$/i];

/** Find the primary signature label segment on a page, ignoring prose sentences. */
export function findSignatureAnchor(segments) {
  const candidates = [];
  for (const seg of segments) {
    if (!isShortLabel(seg.text, 48, 6)) continue;
    if (SIG_TIER_1.some((re) => re.test(seg.text))) candidates.push({ seg, tier: 1 });
    else if (SIG_TIER_2.some((re) => re.test(seg.text))) candidates.push({ seg, tier: 2 });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.tier - b.tier || b.seg.baselineY - a.seg.baselineY);
  return candidates[0].seg;
}

const DATE_LABEL_RE = /^(?:date\s*signed|signed\s*date|date)\s*:?\s*_*$/i;

/** Find the companion date label segment on the same row to the right, or below the signature label. */
export function findDateAnchor(segments, sigSeg, pageWidth) {
  const candidates = segments.filter((seg) => seg !== sigSeg && isShortLabel(seg.text, 24, 3) && DATE_LABEL_RE.test(seg.text));
  if (!candidates.length) return null;

  const sameRowRight = candidates
    .filter((seg) => Math.abs(seg.baselineY - sigSeg.baselineY) <= Math.max(10, sigSeg.fontH * 1.4) && seg.left > sigSeg.right + 10)
    .sort((a, b) => a.left - b.left);
  if (sameRowRight.length) return sameRowRight[0];

  const below = candidates
    .filter(
      (seg) =>
        seg.baselineY > sigSeg.baselineY + 12 &&
        seg.baselineY <= sigSeg.baselineY + 90 &&
        Math.abs(seg.left - sigSeg.left) <= Math.max(80, pageWidth * 0.2),
    )
    .sort((a, b) => a.baselineY - b.baselineY);
  return below[0] || null;
}

const INLINE_RE = /:\s*_*$|___/;

function labelTextEndX(seg) {
  const prefix = seg.text.replace(/_+$/, '').trimEnd();
  if (!prefix || prefix.length >= seg.text.length) return seg.right;
  const fullW = seg.right - seg.left;
  return seg.left + fullW * (prefix.length / seg.text.length);
}

function computeAnchorBoxes({ sigSeg, dateSeg, segments, pageWidth, pageHeight }) {
  const inlineSig = INLINE_RE.test(sigSeg.text);
  let sigLeft;
  let sigTop;
  let sigW;
  let sigH;

  if (inlineSig) {
    sigLeft = labelTextEndX(sigSeg) + 6;
    const sigBottom = sigSeg.baselineY + 2;
    const above = segments.filter((s) => s !== sigSeg && s.bottom < sigBottom - 8 && s.right > sigLeft - 10 && s.left < sigLeft + 240);
    const nearestAbove = above.sort((a, b) => b.bottom - a.bottom)[0];
    const ceiling = nearestAbove ? nearestAbove.bottom + 4 : sigBottom - 38;
    sigH = clamp(Math.min(32, sigBottom - ceiling), 20, 42);
    sigTop = Math.max(0, sigBottom - sigH);
    const sameRowDate = dateSeg && Math.abs(dateSeg.baselineY - sigSeg.baselineY) <= Math.max(10, sigSeg.fontH * 1.4) && dateSeg.left > sigLeft + 60;
    sigW = sameRowDate ? Math.min(220, Math.max(80, dateSeg.left - sigLeft - 18)) : Math.min(220, Math.max(80, pageWidth - sigLeft - 36));
  } else {
    sigLeft = sigSeg.left;
    const sigBottom = Math.max(22, sigSeg.top - 2);
    const above = segments.filter((s) => s !== sigSeg && s.bottom < sigBottom - 8 && s.right > sigLeft - 10 && s.left < sigLeft + 240);
    const nearestAbove = above.sort((a, b) => b.bottom - a.bottom)[0];
    const ceiling = nearestAbove ? nearestAbove.bottom + 4 : sigBottom - 44;
    sigH = clamp(Math.min(38, sigBottom - ceiling), 22, 46);
    sigTop = Math.max(0, sigBottom - sigH);
    const sameRowDate = dateSeg && Math.abs(dateSeg.baselineY - sigSeg.baselineY) <= Math.max(10, sigSeg.fontH * 1.4) && dateSeg.left > sigLeft + 80;
    sigW = sameRowDate ? Math.min(230, Math.max(90, dateSeg.left - sigLeft - 18)) : Math.min(220, Math.max(90, pageWidth - sigLeft - 90));
  }

  const sigFrac = { x: sigLeft / pageWidth, y: sigTop / pageHeight, w: sigW / pageWidth, h: sigH / pageHeight };
  if (!dateSeg) return { sigFrac, dateFrac: null };

  const inlineDate = INLINE_RE.test(dateSeg.text);
  const dateH = 18;
  const dateLeft = inlineDate ? labelTextEndX(dateSeg) + 6 : dateSeg.left;
  const dateBottom = inlineDate ? dateSeg.baselineY + 2 : Math.max(dateH, dateSeg.top - 2);
  const dateTop = Math.max(0, dateBottom - dateH);
  const dateW = Math.max(40, Math.min(120, pageWidth - dateLeft - 18));

  return {
    sigFrac,
    dateFrac: { x: dateLeft / pageWidth, y: dateTop / pageHeight, w: dateW / pageWidth, h: dateH / pageHeight },
  };
}

async function detectTextAnchorPlacement(pdfBytes) {
  const { doc, close } = await openPdfjs(pdfBytes);
  try {
    for (let pageIndex = doc.numPages - 1; pageIndex >= 0; pageIndex--) {
      const { viewport, items } = await pageTextItems(doc, pageIndex);
      const segments = groupLabelSegments(items);
      const sigSeg = findSignatureAnchor(segments);
      if (!sigSeg) continue;
      const dateSeg = findDateAnchor(segments, sigSeg, viewport.width);
      const { sigFrac, dateFrac } = computeAnchorBoxes({
        sigSeg,
        dateSeg,
        segments,
        pageWidth: viewport.width,
        pageHeight: viewport.height,
      });
      return normalizePlacement({
        ...anchorFor(pageIndex, doc.numPages),
        ...sigFrac,
        ...(dateFrac ? { date: dateFrac } : {}),
      });
    }
    return null;
  } finally {
    await close().catch(() => {});
  }
}

/**
 * Inspect an uploaded PDF for an AcroForm signature widget or text anchor label
 * (such as "Authorized signature" / "Date signed") and return a normalized placement,
 * or null when no signature anchor is found.
 */
export async function detectSignaturePlacement(pdfBytes) {
  const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  const acro = detectAcroFormPlacement(doc);
  if (acro) return acro;
  return detectTextAnchorPlacement(pdfBytes);
}
