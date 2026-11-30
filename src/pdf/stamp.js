import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { DRAFT_SERIAL } from '../forms/serial.js';

const BLACK = rgb(0, 0, 0);
const DRAFT_RED = rgb(0.75, 0.1, 0.1);

/**
 * Draw the serial-number stamp onto an already rendered PDF and return the new bytes.
 * Works on any handler's output, so every form shares one stamp. `serial` is the issued,
 * formatted number; leave it empty for the DRAFT placeholder (previews, unsigned forms).
 */
export async function stampSerial(pdfBytes, stamp, serial = '') {
  const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  const fonts = await embedStampFonts(doc);
  drawSerialStamp(doc.getPage(stamp.page || 0), stamp.rect, serial, fonts);
  return Buffer.from(await doc.save());
}

export async function embedStampFonts(doc) {
  return { regular: await doc.embedFont(StandardFonts.Helvetica), bold: await doc.embedFont(StandardFonts.HelveticaBold) };
}

/** The stamp itself, at `rect` in the page's current coordinate system. */
export function drawSerialStamp(page, rect, serial, { regular, bold }) {
  const draft = !serial;
  const color = draft ? DRAFT_RED : BLACK;
  const [x, y, w, h] = rect;

  page.drawRectangle({ x, y, width: w, height: h, borderColor: color, borderWidth: 0.8 });

  const label = 'SERIAL NO.';
  const labelSize = 6.5;
  const labelY = draft ? y + h / 2 + 1 : y + (h - regular.heightAtSize(labelSize, { descender: false })) / 2;
  page.drawText(label, { x: x + 5, y: labelY, size: labelSize, font: regular, color });
  if (draft) page.drawText('issued when signed', { x: x + 5, y: y + h / 2 - 6, size: 5.5, font: regular, color });

  const text = draft ? DRAFT_SERIAL : String(serial);
  const left = x + 5 + regular.widthOfTextAtSize(draft ? 'issued when signed' : label, draft ? 5.5 : labelSize) + 6;
  let size = Math.min(14, h * 0.6);
  while (size > 6 && bold.widthOfTextAtSize(text, size) > x + w - 6 - left) size -= 0.25;
  page.drawText(text, {
    x: x + w - 6 - bold.widthOfTextAtSize(text, size),
    y: y + (h - bold.heightAtSize(size, { descender: false })) / 2,
    size,
    font: bold,
    color,
  });
}
