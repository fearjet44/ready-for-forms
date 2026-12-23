import { PDFDocument, concatTransformationMatrix, popGraphicsState, pushGraphicsState, rgb } from 'pdf-lib';
import { flattenPdfDocument } from '../pdf/flatten.js';
import { drawSerialStamp, embedStampFonts } from '../pdf/stamp.js';
import { effectiveCropBox, extractPageTextBoxes } from './detect.js';
import { placementBox, resolveDatePageIndex, resolvePageIndex, visualFrame } from './placement.js';

export const MAX_PAGES = 50;
export const MAX_BATCH_NAME = 120;
const INK = rgb(0.05, 0.1, 0.45);
const SERIAL_STAMP = { width: 124, height: 22, right: 18, bottom: 14, top: 12, left: 72 };
const EXPORT_HINT = 'Export it to PDF first (in Word: File > Save As > PDF), then upload the PDF.';

export class UploadError extends Error {
  constructor(message, { code, status = 422 } = {}) {
    super(message);
    this.name = 'UploadError';
    this.code = code;
    this.status = status;
  }
}

/** Keep the name the user picked, minus any path and control characters. */
export function cleanFilename(name) {
  const base = String(name ?? '')
    .normalize('NFC')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return (base || 'document.pdf').slice(0, 200);
}

/** Validate and clean an optional custom batch name (`null` clears it). */
export function normalizeBatchName(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw)
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length > MAX_BATCH_NAME) {
    throw Object.assign(new Error(`Batch name must be ${MAX_BATCH_NAME} characters or fewer`), {
      status: 400,
      expose: true,
      code: 'invalid_name',
    });
  }
  return cleaned;
}

/** Safe ZIP download filename, using the batch name when set. */
export function batchZipFilename(batch, dateStr, defaultScope = 'DA') {
  if (batch?.name) {
    const safe = String(batch.name)
      .normalize('NFC')
      .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 100)
      .replace(/^[.-]+|[.-]+$/g, '');
    if (safe) return `${safe}.zip`;
  }
  if (batch?.serialEnabled !== false) {
    const scopeLabel = batch?.serialScope || defaultScope || 'DA';
    return `${scopeLabel}-batch-${batch.id}-${dateStr}.zip`;
  }
  return `batch-${batch.id}-${dateStr}.zip`;
}

/** Ensure distinct ZIP entry filenames when a no-serial batch holds duplicate upload names. */
export function uniqueZipFilename(usedLowerSet, candidateName) {
  const clean = cleanFilename(candidateName);
  const key = clean.toLowerCase();
  if (!usedLowerSet.has(key)) {
    usedLowerSet.add(key);
    return clean;
  }
  const ext = clean.toLowerCase().endsWith('.pdf') ? clean.slice(-4) : '';
  const stem = ext ? clean.slice(0, -4) : clean;
  let n = 2;
  while (true) {
    const candidate = `${stem} (${n})${ext}`;
    const cKey = candidate.toLowerCase();
    if (!usedLowerSet.has(cKey)) {
      usedLowerSet.add(cKey);
      return candidate;
    }
    n += 1;
  }
}

/** `DA-0001_<original-name>.pdf` when serials are on, `<original-name>.pdf` when serials are off, or `VOID_...` if voided. */
export function signedFilename(serial, filename, { serialEnabled = true } = {}) {
  const base = cleanFilename(filename)
    .replace(/\.pdf$/i, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (serial) return `${serial}_${base || 'document'}.pdf`;
  if (!serialEnabled) return `${base || 'document'}.pdf`;
  return `VOID_${base || 'document'}.pdf`;
}

/**
 * Check an upload is a PDF we can stamp. The bytes decide, not the name: a Word file renamed
 * to .pdf is still refused, with the hint to export it properly.
 */
export async function inspectUpload(bytes, filename) {
  const name = `"${cleanFilename(filename)}"`;
  if (!bytes?.length) throw new UploadError(`${name} is empty.`, { code: 'empty' });
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('latin1');
  if (!head.includes('%PDF-')) {
    const office = head.startsWith('PK\u0003\u0004') || head.startsWith('\u00d0\u00cf\u0011\u00e0');
    const kind = office || /\.(docx?|rtf|odt|pages)$/i.test(filename || '') ? 'is a Word or other document file, not a PDF' : 'is not a PDF';
    throw new UploadError(`${name} ${kind}. ${EXPORT_HINT}`, { code: 'not_pdf', status: 415 });
  }
  let pageCount;
  try {
    // pdf-lib loads leniently; reading the page tree is what proves the file is usable.
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    pageCount = doc.getPageCount();
    for (const page of doc.getPages()) page.getCropBox();
  } catch (err) {
    if (err?.name === 'EncryptedPDFError' || /encrypt/i.test(err?.message || '')) {
      throw new UploadError(`${name} is password-protected. Export it again without a password.`, { code: 'encrypted' });
    }
    throw new UploadError(`${name} could not be read as a PDF (it may be damaged). ${EXPORT_HINT}`, { code: 'unreadable' });
  }
  if (pageCount < 1) throw new UploadError(`${name} has no pages.`, { code: 'no_pages' });
  if (pageCount > MAX_PAGES) throw new UploadError(`${name} has ${pageCount} pages; the limit is ${MAX_PAGES}.`, { code: 'too_many_pages' });
  return { pageCount };
}

/** Calendar date of `date` in `timeZone`, as YYYY-MM-DD. */
export function signedDate(date, timeZone = 'UTC') {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: String(tz) });
    return Boolean(tz);
  } catch {
    return false;
  }
}

const frameOf = (page) => visualFrame({ cropBox: effectiveCropBox(page), rotation: page.getRotation().angle });

/** Draw in the page's visual frame, so margins and the placement box match what the reader sees. */
function inVisualFrame(page, frame, draw) {
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...frame.matrix));
  draw();
  page.pushOperators(popGraphicsState());
}

function overlapArea([ax, ay, aw, ah], [bx, by, bw, bh]) {
  const xOverlap = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const yOverlap = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  return xOverlap * yOverlap;
}

/**
 * Serial stamp rect on visual page 1. Defaults to the clear bottom-right margin and falls back
 * across margin candidates when any `occupied` rects collide with it.
 */
export function serialStampRect(frame, occupied = []) {
  const { width: w, height: h, right, bottom, top, left } = SERIAL_STAMP;
  const candidates = [
    [Math.max(4, frame.width - right - w), bottom, w, h],
    [Math.max(4, (frame.width - w) / 2), bottom, w, h],
    [Math.min(left, Math.max(4, frame.width - w - 4)), bottom, w, h],
    [Math.max(4, frame.width - right - w), Math.max(4, frame.height - top - h), w, h],
    [Math.max(4, (frame.width - w) / 2), Math.max(4, frame.height - top - h), w, h],
  ];
  if (!occupied?.length) return candidates[0];

  const pad = 3;
  let best = candidates[0];
  let bestArea = Infinity;
  for (const rect of candidates) {
    const padded = [rect[0] - pad, rect[1] - pad, rect[2] + pad * 2, rect[3] + pad * 2];
    const area = occupied.reduce((sum, occ) => sum + overlapArea(padded, occ), 0);
    if (area === 0) return rect;
    if (area < bestArea) {
      bestArea = area;
      best = rect;
    }
  }
  return best;
}

/**
 * Stamp a batch document: optionally the serial in a clear margin of page 1 (default bottom right),
 * and each signer's signature image with their signed date in their Date Signed field (on that
 * field's page) or beside the signature. `placement`/`signaturePng`/`dateText` are the batch
 * signer's; `stamps` adds co-signers' marks ({ placement, signaturePng, dateText }) in signing order.
 * When `includeSerial` is true and `serial` is empty, draws the red DRAFT stamp (previews and the
 * pre-flight check). When `includeSerial` is false, draws no serial or DRAFT stamp.
 */
export async function stampDocument(originalPdf, { serial = '', includeSerial = true, placement, signaturePng, dateText, stamps = [] }) {
  const doc = await PDFDocument.load(originalPdf, { updateMetadata: false });
  const fonts = await embedStampFonts(doc);
  flattenPdfDocument(doc, { font: fonts.regular });
  const pages = doc.getPages();

  const requested = [{ placement, signaturePng, dateText }, ...(Array.isArray(stamps) ? stamps : [])];
  const marks = requested
    .filter((m) => m?.placement && m.signaturePng)
    .map((m) => {
      const sigPageIndex = resolvePageIndex(m.placement, pages.length);
      const sigBox = placementBox(frameOf(pages[sigPageIndex]), m.placement);
      const datePageIndex = m.placement.date ? resolveDatePageIndex(m.placement, pages.length) : sigPageIndex;
      const dateBox = m.placement.date ? placementBox(frameOf(pages[datePageIndex]), m.placement.date) : null;
      return { ...m, sigPageIndex, sigBox, datePageIndex, dateBox };
    });

  let serialRect = null;
  if (includeSerial) {
    const occupied = await extractPageTextBoxes(originalPdf, 0).catch(() => []);
    for (const m of marks) {
      if (m.sigPageIndex === 0) occupied.push(m.sigBox);
      if (m.datePageIndex === 0 && m.dateBox) occupied.push(m.dateBox);
    }
    const first = pages[0];
    const firstFrame = frameOf(first);
    serialRect = serialStampRect(firstFrame, occupied);
    inVisualFrame(first, firstFrame, () => drawSerialStamp(first, serialRect, serial, fonts));
  }

  for (const m of marks) {
    const sigPage = pages[m.sigPageIndex];
    const sigFrame = frameOf(sigPage);
    const png = await doc.embedPng(m.signaturePng);
    inVisualFrame(sigPage, sigFrame, () => {
      const [x, y, w, h] = m.sigBox;
      const scale = Math.min(w / png.width, h / png.height);
      const dw = png.width * scale;
      const dh = png.height * scale;
      sigPage.drawImage(png, { x: x + (w - dw) / 2, y: y + (h - dh) / 2, width: dw, height: dh });
      if (m.dateText && (!m.placement.date || m.datePageIndex === m.sigPageIndex)) {
        drawDate(sigPage, sigFrame, m.sigBox, m.dateText, fonts.regular, m.placement.date);
      }
    });
    if (m.dateText && m.placement.date && m.datePageIndex !== m.sigPageIndex) {
      const datePage = pages[m.datePageIndex];
      const dateFrame = frameOf(datePage);
      inVisualFrame(datePage, dateFrame, () => {
        drawDate(datePage, dateFrame, m.sigBox, m.dateText, fonts.regular, m.placement.date);
      });
    }
  }
  const signatures = marks.map((m) => ({
    pageIndex: m.sigPageIndex,
    box: m.sigBox,
    datePageIndex: m.datePageIndex,
    dateBox: m.dateBox,
  }));
  const primary = placement && signaturePng ? signatures[0] : null;
  return {
    pdf: Buffer.from(await doc.save()),
    signature: primary ? { pageIndex: primary.pageIndex, box: primary.box } : null,
    signatures,
    serialRect,
  };
}

/** The signed date, right of the box; below it when there is no room on the right; above as a last resort. */
export function dateTextPosition(frame, [x, y, w, h], textWidth, size) {
  const cap = size * 0.72;
  if (x + w + 6 + textWidth <= frame.width - 6) return { x: x + w + 6, y: y + (h - cap) / 2 };
  if (y - size - 2 >= 4) return { x, y: y - size - 2 };
  return { x, y: Math.min(y + h + 3, frame.height - size - 2) };
}

function drawDate(page, frame, box, text, font, datePlacement = null) {
  if (datePlacement) {
    const [dx, dy, dw, dh] = placementBox(frame, datePlacement);
    let size = Math.min(11, Math.max(8, dh * 0.58));
    while (size > 7 && font.widthOfTextAtSize(text, size) > dw - 2) size -= 0.25;
    const at = { x: dx + 1, y: dy + Math.max(2, (dh - size * 0.72) / 3) };
    page.drawText(text, { ...at, size, font, color: INK });
    return;
  }
  const size = Math.min(11, Math.max(8, box[3] * 0.28));
  const at = dateTextPosition(frame, box, font.widthOfTextAtSize(text, size), size);
  page.drawText(text, { ...at, size, font, color: INK });
}
