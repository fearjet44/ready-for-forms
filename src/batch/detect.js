import { PDFDocument, PDFName } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { anchorFor, normalizePlacement, userRectToFractions, visualFrame } from './placement.js';

const STANDARD_FONT_DATA_URL = new URL('../../node_modules/pdfjs-dist/standard_fonts/', import.meta.url).href;
const CMAP_URL = new URL('../../node_modules/pdfjs-dist/cmaps/', import.meta.url).href;

const clamp = (n, min, max) => Math.min(Math.max(n, min), max);

const applyMatrix = (m, [x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** Extract near-vertical lines and thin vertical rectangles in visual coordinates. */
async function extractVerticalDividers(pdoc, pageIndex) {
  const page = await pdoc.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale: 1 });
  const opList = await page.getOperatorList().catch(() => null);
  if (!opList) return [];

  const { OPS, Util } = pdfjs;
  const dividers = [];
  const stack = [];
  let ctm = [...viewport.transform];

  const recordSeg = (p1, p2) => {
    const [x1, y1] = applyMatrix(ctm, p1);
    const [x2, y2] = applyMatrix(ctm, p2);
    if (Math.abs(x2 - x1) <= 3.5 && Math.abs(y2 - y1) >= 30) {
      dividers.push({ x: (x1 + x2) / 2, top: Math.min(y1, y2), bottom: Math.max(y1, y2) });
    }
  };

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i];
    if (fn === OPS.save) {
      stack.push(ctm);
      ctm = [...ctm];
    } else if (fn === OPS.restore) {
      if (stack.length) ctm = stack.pop();
    } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
      ctm = Util.transform(ctm, args);
    } else if (fn === OPS.constructPath && Array.isArray(args)) {
      const coords = args[1]?.[0];
      if (coords && coords.length) {
        let cur = null;
        let subStart = null;
        let j = 0;
        while (j < coords.length) {
          const op = coords[j++];
          if (op === 0 && j + 1 < coords.length) {
            cur = [coords[j], coords[j + 1]];
            subStart = cur;
            j += 2;
          } else if (op === 1 && j + 1 < coords.length) {
            const next = [coords[j], coords[j + 1]];
            if (cur) recordSeg(cur, next);
            cur = next;
            j += 2;
          } else if (op === 2 && j + 5 < coords.length) {
            cur = [coords[j + 4], coords[j + 5]];
            j += 6;
          } else if (op === 3 && j + 3 < coords.length) {
            cur = [coords[j + 2], coords[j + 3]];
            j += 4;
          } else if (op === 4) {
            if (cur && subStart) recordSeg(cur, subStart);
            cur = subStart;
          } else {
            break;
          }
        }
      } else if (args[2] && args[2].length >= 4) {
        const [bx0, by0, bx1, by1] = args[2];
        const pts = [
          applyMatrix(ctm, [bx0, by0]),
          applyMatrix(ctm, [bx1, by1]),
        ];
        const w = Math.abs(pts[1][0] - pts[0][0]);
        const h = Math.abs(pts[1][1] - pts[0][1]);
        if (w <= 4 && h >= 30) {
          dividers.push({
            x: (pts[0][0] + pts[1][0]) / 2,
            top: Math.min(pts[0][1], pts[1][1]),
            bottom: Math.max(pts[0][1], pts[1][1]),
          });
        }
      }
    }
  }
  return dividers;
}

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
      const frac = userRectToFractions(frames[pageIndex], [r.x, r.y, r.x + r.width, r.y + r.height]);
      const sigRelated = /sig.*date|date.*sig|signed/i.test(name) ? 0 : 1;
      const samePage = pageIndex === bestSig.pageIndex ? 0 : 1;
      const dist = samePage === 0 ? Math.hypot(frac.x - bestSig.frac.x, frac.y - bestSig.frac.y) : pageIndex;
      dateCandidates.push({ pageIndex, frac, samePage, sigRelated, dist });
    }
  }
  dateCandidates.sort((a, b) => a.samePage - b.samePage || a.sigRelated - b.sigRelated || a.dist - b.dist);

  let dateObj;
  if (dateCandidates.length) {
    const chosen = dateCandidates[0];
    dateObj = chosen.pageIndex === bestSig.pageIndex ? chosen.frac : { ...chosen.frac, ...anchorFor(chosen.pageIndex, pages.length) };
  }

  return normalizePlacement({
    ...anchorFor(bestSig.pageIndex, pages.length),
    ...bestSig.frac,
    ...(dateObj ? { date: dateObj } : {}),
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

const FILL_RUN_RE = /[_\-–—.]{2,}$/;
const stripFillChars = (text) => String(text || '').replace(FILL_RUN_RE, '').trimEnd();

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
const CLOSING_RE =
  /^(?:sincerely(?:\s+yours)?|respectfully(?:\s+yours)?|(?:best|kind|warm)\s+regards|regards|yours\s+(?:truly|sincerely|faithfully)|very\s+truly\s+yours|thank\s+you)\s*,?\s*$/i;

function signatureTier(seg) {
  const clean = stripFillChars(seg?.text);
  if (!isShortLabel(clean, 48, 6)) return 0;
  if (SIG_TIER_1.some((re) => re.test(clean))) return 1;
  if (SIG_TIER_2.some((re) => re.test(clean))) return 2;
  return 0;
}

/** Find the primary signature label segment on a page, ignoring prose sentences. */
export function findSignatureAnchor(segments) {
  const candidates = [];
  for (const seg of segments) {
    const tier = signatureTier(seg);
    if (tier > 0) candidates.push({ seg, tier });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (Math.abs(a.seg.baselineY - b.seg.baselineY) > 12) return b.seg.baselineY - a.seg.baselineY;
    return a.seg.left - b.seg.left;
  });
  return candidates[0].seg;
}

/** Find a letter closing phrase (such as "Sincerely," or "Best regards,") when no explicit signature label exists. */
export function findClosingAnchor(segments) {
  const candidates = segments.filter((seg) => isShortLabel(seg.text, 40, 5) && CLOSING_RE.test(seg.text));
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.baselineY - a.baselineY || a.left - b.left);
  return candidates[0];
}

const DATE_LABEL_RE =
  /^(?:date\s*signed|signed\s*date|date\s+of\s+(?:signature|approval)|approval\s+date|date)\s*:?\s*(?:[_\-–—.]{2,})?\s*$/i;

function rightColumnBoundary(segLeft, topY, bottomY, { segments, dividers, pageWidth, exclude = [] }) {
  let limit = pageWidth - 18;
  for (const d of dividers || []) {
    if (d.x > segLeft + 24 && d.bottom >= topY - 24 && d.top <= bottomY + 24) {
      limit = Math.min(limit, d.x - 8);
    }
  }
  for (const s of segments || []) {
    if (exclude.includes(s)) continue;
    if (s.left <= segLeft + 20) continue;
    if (s.bottom < topY - 12 || s.top > bottomY + 18) continue;
    if (Math.abs(s.baselineY - bottomY) <= 14 || s.left > segLeft + 90) {
      limit = Math.min(limit, s.left - 12);
    }
  }
  return limit;
}

/** Find the companion date label segment on the same row to the right (same column), or below the signature label. */
export function findDateAnchor(segments, sigSeg, pageWidth, dividers = []) {
  const candidates = segments.filter(
    (seg) => seg !== sigSeg && isShortLabel(stripFillChars(seg.text), 28, 4) && DATE_LABEL_RE.test(seg.text),
  );
  if (!candidates.length) return null;

  const dividerRight = (dividers || [])
    .filter((d) => d.x > sigSeg.left + 24 && d.bottom >= sigSeg.top - 30 && d.top <= sigSeg.bottom + 30)
    .sort((a, b) => a.x - b.x)[0]?.x;

  const sameRowColRight = rightColumnBoundary(sigSeg.left, sigSeg.top - 38, sigSeg.baselineY + 4, {
    segments,
    dividers,
    pageWidth,
    exclude: [sigSeg, ...candidates],
  });
  const sameRowLimit = Math.min(sameRowColRight, dividerRight ?? Infinity);

  const sameRowRight = candidates
    .filter(
      (seg) =>
        Math.abs(seg.baselineY - sigSeg.baselineY) <= Math.max(10, sigSeg.fontH * 1.4) &&
        seg.left > sigSeg.right + 10 &&
        seg.left < sameRowLimit,
    )
    .sort((a, b) => a.left - b.left);
  if (sameRowRight.length) return sameRowRight[0];

  const belowColRight = rightColumnBoundary(sigSeg.left, sigSeg.top - 38, sigSeg.baselineY + 4, {
    segments,
    dividers,
    pageWidth,
    exclude: [sigSeg],
  });
  const belowLimit = Math.min(belowColRight, dividerRight ?? Infinity);

  const nextSigBelowY = segments
    .filter(
      (s) =>
        s !== sigSeg &&
        signatureTier(s) > 0 &&
        s.baselineY > sigSeg.baselineY + 12 &&
        s.left >= sigSeg.left - 40 &&
        s.left < belowLimit &&
        (belowLimit < pageWidth - 20 || Math.abs(s.left - sigSeg.left) <= Math.max(80, pageWidth * 0.2)),
    )
    .sort((a, b) => a.baselineY - b.baselineY)[0]?.baselineY;

  const maxBelowY = Math.min(sigSeg.baselineY + 180, nextSigBelowY ?? Infinity);
  const below = candidates
    .filter(
      (seg) =>
        seg.baselineY > sigSeg.baselineY + 12 &&
        seg.baselineY <= maxBelowY &&
        seg.left < belowLimit &&
        (belowLimit < pageWidth - 20
          ? seg.left >= sigSeg.left - 40
          : Math.abs(seg.left - sigSeg.left) <= Math.max(80, pageWidth * 0.2)),
    )
    .sort((a, b) => a.baselineY - b.baselineY);
  return below[0] || null;
}

/** Find a standalone blank Date label on another page (e.g., letter Date: on page 1 when signature is on page 2). */
function findStandaloneDateAnchor(segments, pageWidth) {
  const candidates = segments.filter((seg) => isShortLabel(stripFillChars(seg.text), 28, 4) && DATE_LABEL_RE.test(seg.text));
  if (!candidates.length) return null;
  for (const seg of candidates) {
    // Skip labels that already have a filled date value on the same line to the right.
    const hasValueRight = segments.some(
      (other) =>
        other !== seg &&
        Math.abs(other.baselineY - seg.baselineY) <= Math.max(8, seg.fontH * 1.2) &&
        other.left > seg.right - 2 &&
        other.left < seg.right + 140 &&
        /\d/.test(other.text),
    );
    if (!hasValueRight) return seg;
  }
  return null;
}

const INLINE_RE = /:\s*(?:[_\-–—.]{2,})?$|___|---|\.\.\./;

function labelTextEndX(seg) {
  const prefix = seg.text.replace(FILL_RUN_RE, '').trimEnd();
  if (!prefix || prefix.length >= seg.text.length) return seg.right;
  const fullW = seg.right - seg.left;
  return seg.left + fullW * (prefix.length / seg.text.length);
}

function computeDateBox({ dateSeg, segments, dividers, pageWidth, pageHeight, maxRight = Infinity }) {
  const inlineDate = INLINE_RE.test(dateSeg.text);
  const dateH = 18;
  const dateLeft = inlineDate ? labelTextEndX(dateSeg) + 6 : dateSeg.left;
  const dateBottom = inlineDate ? dateSeg.baselineY + 2 : Math.max(dateH, dateSeg.top - 2);
  const dateTop = Math.max(0, dateBottom - dateH);
  const colRight = Math.min(
    rightColumnBoundary(dateSeg.left, dateTop, dateBottom, {
      segments,
      dividers,
      pageWidth,
      exclude: [dateSeg],
    }),
    maxRight,
  );
  const dateW = Math.max(36, Math.min(120, colRight - dateLeft));
  return { x: dateLeft / pageWidth, y: dateTop / pageHeight, w: dateW / pageWidth, h: dateH / pageHeight };
}

function computeAnchorBoxes({ sigSeg, dateSeg, segments, dividers = [], pageWidth, pageHeight, isClosing = false }) {
  let sigLeft;
  let sigTop;
  let sigW;
  let sigH;
  let sigColRight;
  let isSameRowDate = false;

  if (isClosing) {
    sigLeft = sigSeg.left;
    const rawTop = sigSeg.bottom + 6;
    const below = segments
      .filter((s) => s !== sigSeg && s !== dateSeg && s.top > sigSeg.bottom + 14 && s.right > sigLeft - 20 && s.left < sigLeft + 240)
      .sort((a, b) => a.top - b.top);
    const nextLine = below[0];
    const maxBottom = nextLine ? nextLine.top - 4 : rawTop + 36;
    sigH = clamp(maxBottom - rawTop, 24, 44);
    sigTop = Math.min(Math.max(0, rawTop), Math.max(0, pageHeight - sigH - 6));
    const colRight = rightColumnBoundary(sigLeft, sigTop, sigTop + sigH, {
      segments,
      dividers,
      pageWidth,
      exclude: [sigSeg, ...(dateSeg ? [dateSeg] : [])],
    });
    sigColRight = colRight;
    const sameRowDate = dateSeg && Math.abs(dateSeg.baselineY - (sigTop + sigH)) <= 16 && dateSeg.left > sigLeft + 60;
    isSameRowDate = Boolean(sameRowDate);
    const maxRight = sameRowDate ? Math.min(colRight, dateSeg.left - 14) : colRight;
    sigW = Math.min(220, Math.max(70, maxRight - sigLeft));
  } else {
    const inlineSig = INLINE_RE.test(sigSeg.text);
    const inlineStart = labelTextEndX(sigSeg) + 6;
    const inlineColRight = rightColumnBoundary(sigSeg.left, sigSeg.top - 38, sigSeg.baselineY + 4, {
      segments,
      dividers,
      pageWidth,
      exclude: [sigSeg, ...(dateSeg ? [dateSeg] : [])],
    });
    const preferInline = inlineSig && inlineColRight - inlineStart >= 64;

    if (preferInline) {
      sigLeft = inlineStart;
      sigColRight = inlineColRight;
      const sigBottom = sigSeg.baselineY + 2;
      const above = segments.filter((s) => s !== sigSeg && s.bottom < sigBottom - 8 && s.right > sigLeft - 10 && s.left < inlineColRight);
      const nearestAbove = above.sort((a, b) => b.bottom - a.bottom)[0];
      const ceiling = nearestAbove ? nearestAbove.bottom + 4 : sigBottom - 38;
      sigH = clamp(Math.min(32, sigBottom - ceiling), 20, 42);
      sigTop = Math.max(0, sigBottom - sigH);
      const sameRowDate = dateSeg && Math.abs(dateSeg.baselineY - sigSeg.baselineY) <= Math.max(10, sigSeg.fontH * 1.4) && dateSeg.left > sigLeft + 60;
      isSameRowDate = Boolean(sameRowDate);
      const maxRight = sameRowDate ? Math.min(inlineColRight, dateSeg.left - 14) : inlineColRight;
      sigW = Math.min(220, Math.max(50, maxRight - sigLeft));
    } else {
      sigLeft = sigSeg.left;
      const sigBottom = Math.max(22, sigSeg.top - 2);
      const colRight = rightColumnBoundary(sigLeft, sigBottom - 44, sigSeg.bottom, {
        segments,
        dividers,
        pageWidth,
        exclude: [sigSeg, ...(dateSeg ? [dateSeg] : [])],
      });
      sigColRight = colRight;
      const above = segments.filter((s) => s !== sigSeg && s.bottom < sigBottom - 8 && s.right > sigLeft - 10 && s.left < colRight);
      const nearestAbove = above.sort((a, b) => b.bottom - a.bottom)[0];
      const ceiling = nearestAbove ? nearestAbove.bottom + 4 : sigBottom - 44;
      sigH = clamp(Math.min(38, sigBottom - ceiling), 22, 46);
      sigTop = Math.max(0, sigBottom - sigH);
      const sameRowDate = dateSeg && Math.abs(dateSeg.baselineY - sigSeg.baselineY) <= Math.max(10, sigSeg.fontH * 1.4) && dateSeg.left > sigLeft + 80;
      isSameRowDate = Boolean(sameRowDate);
      const defaultRight = Math.min(pageWidth - 90, colRight);
      const maxRight = sameRowDate ? Math.min(colRight, dateSeg.left - 14) : Math.min(colRight, colRight < pageWidth - 20 ? colRight : defaultRight);
      sigW = Math.min(220, Math.max(55, maxRight - sigLeft));
    }
  }

  const sigFrac = { x: sigLeft / pageWidth, y: sigTop / pageHeight, w: sigW / pageWidth, h: sigH / pageHeight };
  if (!dateSeg) return { sigFrac, dateFrac: null, sigColRight };

  return {
    sigFrac,
    dateFrac: computeDateBox({
      dateSeg,
      segments,
      dividers,
      pageWidth,
      pageHeight,
      maxRight: isSameRowDate ? Infinity : sigColRight,
    }),
    sigColRight,
  };
}

async function detectTextAnchorPlacement(pdfBytes) {
  const { doc, close } = await openPdfjs(pdfBytes);
  try {
    const pages = [];
    for (let pageIndex = 0; pageIndex < doc.numPages; pageIndex++) {
      const [{ viewport, items }, dividers] = await Promise.all([
        pageTextItems(doc, pageIndex),
        extractVerticalDividers(doc, pageIndex),
      ]);
      pages.push({ pageIndex, viewport, segments: groupLabelSegments(items), dividers });
    }

    let chosen = null;
    let isClosing = false;
    for (let pageIndex = pages.length - 1; pageIndex >= 0; pageIndex--) {
      const sigSeg = findSignatureAnchor(pages[pageIndex].segments);
      if (sigSeg) {
        chosen = { ...pages[pageIndex], sigSeg };
        break;
      }
    }
    if (!chosen) {
      for (let pageIndex = pages.length - 1; pageIndex >= 0; pageIndex--) {
        const closingSeg = findClosingAnchor(pages[pageIndex].segments);
        if (closingSeg) {
          chosen = { ...pages[pageIndex], sigSeg: closingSeg };
          isClosing = true;
          break;
        }
      }
    }
    if (!chosen) return null;

    let dateSeg = findDateAnchor(chosen.segments, chosen.sigSeg, chosen.viewport.width, chosen.dividers);
    let dateFrac = null;

    const { sigFrac, dateFrac: samePageDate, sigColRight } = computeAnchorBoxes({
      sigSeg: chosen.sigSeg,
      dateSeg,
      segments: chosen.segments,
      dividers: chosen.dividers,
      pageWidth: chosen.viewport.width,
      pageHeight: chosen.viewport.height,
      isClosing,
    });
    dateFrac = samePageDate;

    if (!dateFrac && pages.length > 1) {
      for (const page of pages) {
        if (page.pageIndex === chosen.pageIndex) continue;
        const otherDate = findStandaloneDateAnchor(page.segments, page.viewport.width);
        if (otherDate) {
          dateFrac = {
            ...computeDateBox({
              dateSeg: otherDate,
              segments: page.segments,
              dividers: page.dividers,
              pageWidth: page.viewport.width,
              pageHeight: page.viewport.height,
            }),
            ...anchorFor(page.pageIndex, doc.numPages),
          };
          break;
        }
      }
    }

    if (!dateFrac && sigColRight < chosen.viewport.width - 20) {
      const pageWidth = chosen.viewport.width;
      const pageHeight = chosen.viewport.height;
      const sigLeftPt = sigFrac.x * pageWidth;
      const sigRightPt = (sigFrac.x + sigFrac.w) * pageWidth;
      if (sigRightPt + 6 + 64 > sigColRight) {
        const dateH = 16;
        const dateLeft = sigLeftPt;
        const dateW = Math.min(100, Math.max(36, sigColRight - dateLeft));
        const rawTop = isClosing ? (sigFrac.y + sigFrac.h) * pageHeight + 4 : chosen.sigSeg.bottom + 4;
        const dateTop = clamp(rawTop, 0, Math.max(0, pageHeight - dateH - 4));
        dateFrac = { x: dateLeft / pageWidth, y: dateTop / pageHeight, w: dateW / pageWidth, h: dateH / pageHeight };
      }
    }

    return normalizePlacement({
      ...anchorFor(chosen.pageIndex, doc.numPages),
      ...sigFrac,
      ...(dateFrac ? { date: dateFrac } : {}),
    });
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
