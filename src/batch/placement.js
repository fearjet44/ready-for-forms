// Signature placement for batch documents.
//
// A placement is { page, anchor, x, y, w, h }: the box's left/top/width/height as fractions of the
// page as displayed (rotation applied, CropBox), with the origin at the top left. Fractions let one
// placement carry across documents of different page sizes. `anchor` says how `page` counts:
// 'start' is a 0-based page number, 'end' counts back from the last page (0 = last page), so a
// signature placed on the last page of a 1-page letter lands on the last page of a 2-page one.

export const MIN_BOX = 0.02;
const ANCHORS = ['start', 'end'];
const round4 = (n) => Math.round(n * 10_000) / 10_000;

const bad = (message) => Object.assign(new Error(message), { status: 400 });

/** Validate and canonicalize a placement (rounded to 4 decimals, clamped onto the page). */
export function normalizePlacement(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw bad('placement must be an object');
  if (!ANCHORS.includes(p.anchor)) throw bad('placement.anchor must be "start" or "end"');
  if (!Number.isInteger(p.page) || p.page < 0 || p.page > 9999) throw bad('placement.page must be a page index');
  const nums = ['x', 'y', 'w', 'h'].map((k) => p[k]);
  if (nums.some((n) => typeof n !== 'number' || !Number.isFinite(n))) throw bad('placement x, y, w and h must be numbers');
  let [x, y, w, h] = nums;
  if (w < MIN_BOX || h < MIN_BOX || w > 1 || h > 1) throw bad('placement box is too small or too large');
  if (x < -0.001 || y < -0.001 || x + w > 1.001 || y + h > 1.001) throw bad('placement box must be on the page');
  w = round4(w);
  h = round4(h);
  x = round4(Math.min(Math.max(x, 0), 1 - w));
  y = round4(Math.min(Math.max(y, 0), 1 - h));
  return { page: p.page, anchor: p.anchor, x, y, w, h };
}

export const samePlacement = (a, b) =>
  Boolean(a && b) && ['page', 'anchor', 'x', 'y', 'w', 'h'].every((k) => a[k] === b[k]);

/** Turn a page chosen on a document into a placement anchor: the last page counts from the end. */
export function anchorFor(pageIndex, pageCount) {
  return pageIndex === pageCount - 1 ? { page: 0, anchor: 'end' } : { page: pageIndex, anchor: 'start' };
}

/** 0-based page the placement lands on in a document with `pageCount` pages (clamped). */
export function resolvePageIndex(placement, pageCount) {
  const last = Math.max(pageCount - 1, 0);
  return placement.anchor === 'end' ? Math.max(last - placement.page, 0) : Math.min(placement.page, last);
}

/**
 * The page as displayed: its visual width/height and the matrix mapping visual coordinates
 * (origin bottom left of what the reader sees) into PDF user space, for /Rotate 0/90/180/270.
 */
export function visualFrame({ cropBox, rotation }) {
  const { x: x0, y: y0, width: cw, height: ch } = cropBox;
  const x1 = x0 + cw;
  const y1 = y0 + ch;
  switch ((((rotation || 0) % 360) + 360) % 360) {
    case 90:
      return { width: ch, height: cw, matrix: [0, 1, -1, 0, x1, y0] };
    case 180:
      return { width: cw, height: ch, matrix: [-1, 0, 0, -1, x1, y1] };
    case 270:
      return { width: ch, height: cw, matrix: [0, -1, 1, 0, x0, y1] };
    default:
      return { width: cw, height: ch, matrix: [1, 0, 0, 1, x0, y0] };
  }
}

/** The placement box in visual points: [x, y, w, h] with a bottom-left origin. */
export function placementBox(frame, placement) {
  const w = placement.w * frame.width;
  const h = placement.h * frame.height;
  return [placement.x * frame.width, frame.height - placement.y * frame.height - h, w, h];
}

/** Apply a visual-frame matrix to a point (for tests and diagnostics). */
export function toUserSpace([a, b, c, d, e, f], [u, v]) {
  return [a * u + c * v + e, b * u + d * v + f];
}
