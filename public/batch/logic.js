// Pure queue logic for the batch-signing page. No DOM, so the browser and the tests share it.

/** Where a new batch's signature box starts: the last page, over a typical signature line. */
export const DEFAULT_PLACEMENT = Object.freeze({ page: 0, anchor: 'end', x: 0.12, y: 0.78, w: 0.34, h: 0.07 });

/** Smallest box a finger can still grab. The server allows slightly smaller. */
export const MIN_BOX = 0.06;

const round4 = (n) => Math.round(n * 10_000) / 10_000;
const clamp01 = (n) => Math.min(1, Math.max(0, n));

/** Keep a box on the page. Width and height never shrink below MIN_BOX or grow past the page. */
export function clampBox({ x, y, w, h }) {
  const width = round4(Math.min(Math.max(w, MIN_BOX), 1));
  const height = round4(Math.min(Math.max(h, MIN_BOX), 1));
  return {
    x: round4(Math.min(Math.max(x, 0), 1 - width)),
    y: round4(Math.min(Math.max(y, 0), 1 - height)),
    w: width,
    h: height,
  };
}

const stripDate = (box) => {
  if (!box?.date) return box;
  const { date: _date, ...rest } = box;
  return rest;
};

/** Move the box by a fraction of the page, keeping its size. */
export function moveBox(box, dx, dy) {
  return { ...stripDate(box), ...clampBox({ ...box, x: box.x + dx, y: box.y + dy }) };
}

/** Center the box on a tap, keeping its size. */
export function placeBoxAt(box, fx, fy) {
  return { ...stripDate(box), ...clampBox({ ...box, x: fx - box.w / 2, y: fy - box.h / 2 }) };
}

/** Resize from the top-left corner, which stays put. The pointer is the new bottom-right. */
export function resizeBox(box, right, bottom) {
  return {
    ...stripDate(box),
    ...clampBox({
      x: box.x,
      y: box.y,
      w: Math.min(Math.max(right - box.x, MIN_BOX), 1 - box.x),
      h: Math.min(Math.max(bottom - box.y, MIN_BOX), 1 - box.y),
    }),
  };
}

/** The last page counts from the end, so one placement fits letters of different lengths. */
export function anchorFor(pageIndex, pageCount) {
  const last = Math.max(pageCount - 1, 0);
  const index = Math.min(Math.max(pageIndex, 0), last);
  return index === last ? { page: 0, anchor: 'end' } : { page: index, anchor: 'start' };
}

/** 0-based page a placement lands on. */
export function pageOf(placement, pageCount) {
  const last = Math.max(pageCount - 1, 0);
  return placement.anchor === 'end' ? Math.max(last - placement.page, 0) : Math.min(placement.page, last);
}

/** The same box, retargeted at a page the signer tapped. */
export function placementOnPage(placement, pageIndex, pageCount) {
  return { ...stripDate(placement), ...anchorFor(pageIndex, pageCount) };
}

const sameRect = (a, b) => Boolean(a && b) && ['x', 'y', 'w', 'h'].every((k) => a[k] === b[k]);

export const sameBox = (a, b) =>
  Boolean(a && b) &&
  ['page', 'anchor', 'x', 'y', 'w', 'h'].every((k) => a[k] === b[k]) &&
  (a.date == null && b.date == null ? true : sameRect(a.date, b.date));

/** "7 of 23" — position in the queue, counting from 1. */
export const progressText = (index, total) => `${index + 1} of ${total}`;

/** The document after `index`, or -1 at the end of the queue. */
export function nextIndex(documents, index) {
  return index + 1 < documents.length ? index + 1 : -1;
}

export function prevIndex(index) {
  return index > 0 ? index - 1 : -1;
}

/** True when the signer has finished the current document and can leave the queue via Done. */
export function showDoneButton(documents, index) {
  if (!Array.isArray(documents) || documents[index]?.status !== 'signed') return false;
  return nextIndex(documents, index) < 0 || documents.every((d) => d.status === 'signed' || d.status === 'skipped');
}

/**
 * A file the page can tell is not a PDF before uploading it. Anything else goes to the server,
 * which decides from the bytes. Returns the message to show, or '' when the file should be sent.
 */
export function obviousNonPdf(file) {
  const name = String(file?.name || '');
  const type = String(file?.type || '');
  if (type === 'application/pdf' || /\.pdf$/i.test(name)) return '';
  if (/\.(docx?|rtf|odt|pages)$/i.test(name) || /wordprocessingml|msword|rtf|opendocument/i.test(type)) {
    return `"${name}" is a Word or other document file, not a PDF. Export it to PDF first (in Word: File > Save As > PDF), then upload the PDF.`;
  }
  if (name || type) return `"${name || 'This file'}" is not a PDF. Export it to PDF first (in Word: File > Save As > PDF), then upload the PDF.`;
  return '';
}
