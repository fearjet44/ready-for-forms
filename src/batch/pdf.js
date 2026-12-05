import { PDFDocument, StandardFonts, concatTransformationMatrix, popGraphicsState, pushGraphicsState, rgb } from 'pdf-lib';
import { flattenPdfDocument } from '../pdf/flatten.js';
import { drawSerialStamp, embedStampFonts } from '../pdf/stamp.js';
import { placementBox, resolvePageIndex, visualFrame } from './placement.js';

export const MAX_PAGES = 50;
const INK = rgb(0.05, 0.1, 0.45);
const SERIAL_STAMP = { width: 124, height: 22, right: 18, top: 12 };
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

/** `DA-0001_<original-name>.pdf`, safe as a ZIP entry and a download name. */
export function signedFilename(serial, filename) {
  const base = cleanFilename(filename)
    .replace(/\.pdf$/i, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return `${serial}_${base || 'document'}.pdf`;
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

const frameOf = (page) => visualFrame({ cropBox: page.getCropBox(), rotation: page.getRotation().angle });

/** Draw in the page's visual frame, so "top right" and the placement box match what the reader sees. */
function inVisualFrame(page, frame, draw) {
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...frame.matrix));
  draw();
  page.pushOperators(popGraphicsState());
}

/** Serial stamp rect, top right of the visual page. */
export const serialStampRect = (frame) => [
  frame.width - SERIAL_STAMP.right - SERIAL_STAMP.width,
  frame.height - SERIAL_STAMP.top - SERIAL_STAMP.height,
  SERIAL_STAMP.width,
  SERIAL_STAMP.height,
];

/**
 * Stamp a batch document: the serial at the top right of page 1, and the signature image with
 * the signed date beside it at the placement. An empty `serial` draws the red DRAFT stamp
 * (previews and the pre-flight check). Returns the new PDF and where the signature went.
 */
export async function stampDocument(originalPdf, { serial = '', placement, signaturePng, dateText }) {
  const doc = await PDFDocument.load(originalPdf, { updateMetadata: false });
  const fonts = await embedStampFonts(doc);
  flattenPdfDocument(doc, { font: fonts.regular });
  const pages = doc.getPages();

  const first = pages[0];
  const firstFrame = frameOf(first);
  inVisualFrame(first, firstFrame, () => drawSerialStamp(first, serialStampRect(firstFrame), serial, fonts));

  let signature = null;
  if (placement && signaturePng) {
    const pageIndex = resolvePageIndex(placement, pages.length);
    const page = pages[pageIndex];
    const frame = frameOf(page);
    const box = placementBox(frame, placement);
    const png = await doc.embedPng(signaturePng);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    inVisualFrame(page, frame, () => {
      const [x, y, w, h] = box;
      const scale = Math.min(w / png.width, h / png.height);
      const dw = png.width * scale;
      const dh = png.height * scale;
      page.drawImage(png, { x: x + (w - dw) / 2, y: y + (h - dh) / 2, width: dw, height: dh });
      if (dateText) drawDate(page, frame, box, dateText, font);
    });
    signature = { pageIndex, box };
  }
  return { pdf: Buffer.from(await doc.save()), signature };
}

/** The signed date, right of the box; below it when there is no room on the right; above as a last resort. */
export function dateTextPosition(frame, [x, y, w, h], textWidth, size) {
  const cap = size * 0.72;
  if (x + w + 6 + textWidth <= frame.width - 6) return { x: x + w + 6, y: y + (h - cap) / 2 };
  if (y - size - 2 >= 4) return { x, y: y - size - 2 };
  return { x, y: Math.min(y + h + 3, frame.height - size - 2) };
}

function drawDate(page, frame, box, text, font) {
  const size = Math.min(11, Math.max(8, box[3] * 0.28));
  const at = dateTextPosition(frame, box, font.widthOfTextAtSize(text, size), size);
  page.drawText(text, { ...at, size, font, color: INK });
}
