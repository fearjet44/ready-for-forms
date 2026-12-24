// Signature placement for batch documents.
//
// A placement is { page, anchor, x, y, w, h }: the box's left/top/width/height as fractions of the
// page as displayed (rotation applied, CropBox), with the origin at the top left. Fractions let one
// placement carry across documents of different page sizes. `anchor` says how `page` counts:
// 'start' (the default) is a 0-based page number, 'end' counts back from the last page and is
// only valid with page: 0 (the last page itself), so a signature placed on the last page of a
// 1-page letter lands on the last page of a 2-page one.

export const MIN_BOX = 0.02;
const MIN_DATE_BOX = 0.01;
const ANCHORS = ['start', 'end'];
const round4 = (n) => Math.round(n * 10_000) / 10_000;

const bad = (message) => Object.assign(new Error(message), { status: 400 });

function normalizeRect(r, label, minSize) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw bad(`${label} must be an object`);
  const nums = ['x', 'y', 'w', 'h'].map((k) => r[k]);
  if (nums.some((n) => typeof n !== 'number' || !Number.isFinite(n))) throw bad(`${label} x, y, w and h must be numbers`);
  let [x, y, w, h] = nums;
  if (w < minSize || h < minSize || w > 1 || h > 1) throw bad(`${label} box is too small or too large`);
  if (x < -0.001 || y < -0.001 || x + w > 1.001 || y + h > 1.001) throw bad(`${label} box must be on the page`);
  w = round4(w);
  h = round4(h);
  x = round4(Math.min(Math.max(x, 0), 1 - w));
  y = round4(Math.min(Math.max(y, 0), 1 - h));
  return { x, y, w, h };
}

function normalizeDatePlacement(d) {
  const rect = normalizeRect(d, 'placement.date', MIN_DATE_BOX);
  const out = { ...rect };
  if (d.page !== undefined && d.page !== null) {
    if (!Number.isInteger(d.page) || d.page < 0 || d.page > 9999) throw bad('placement.date.page must be a page index');
    out.page = d.page;
    const anchor = d.anchor ?? 'start';
    if (!ANCHORS.includes(anchor)) throw bad('placement.date.anchor must be "start" or "end"');
    if (anchor === 'end' && d.page > 0) {
      throw bad('placement.date.anchor "end" only supports page: 0 (last page); use anchor: "start" for explicit 0-based page indices');
    }
    out.anchor = anchor;
  } else if (d.anchor !== undefined && d.anchor !== null) {
    throw bad('placement.date.anchor requires placement.date.page');
  }
  return out;
}

/** Validate and canonicalize a placement (rounded to 4 decimals, clamped onto the page). */
export function normalizePlacement(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw bad('placement must be an object');
  const anchor = p.anchor === undefined || p.anchor === null ? 'start' : p.anchor;
  if (!ANCHORS.includes(anchor)) throw bad('placement.anchor must be "start" or "end"');
  if (!Number.isInteger(p.page) || p.page < 0 || p.page > 9999) throw bad('placement.page must be a page index');
  if (anchor === 'end' && p.page > 0) {
    throw bad('placement.anchor "end" only supports page: 0 (last page); use anchor: "start" for explicit 0-based page indices');
  }
  const box = normalizeRect(p, 'placement', MIN_BOX);
  const out = { page: p.page, anchor, ...box };
  if (p.date != null) out.date = normalizeDatePlacement(p.date);
  return out;
}

const sameRect = (a, b) =>
  Boolean(a && b) &&
  ['x', 'y', 'w', 'h'].every((k) => a[k] === b[k]) &&
  (a.page ?? null) === (b.page ?? null) &&
  (a.anchor ?? null) === (b.anchor ?? null);

export const samePlacement = (a, b) =>
  Boolean(a && b) &&
  ['page', 'anchor', 'x', 'y', 'w', 'h'].every((k) => a[k] === b[k]) &&
  (a.date == null && b.date == null ? true : sameRect(a.date, b.date));

/** Turn a page chosen on a document into a placement anchor: the last page counts from the end. */
export function anchorFor(pageIndex, pageCount) {
  return pageIndex === pageCount - 1 ? { page: 0, anchor: 'end' } : { page: pageIndex, anchor: 'start' };
}

/** 0-based page the placement lands on in a document with `pageCount` pages (clamped). */
export function resolvePageIndex(placement, pageCount) {
  const last = Math.max(pageCount - 1, 0);
  return placement.anchor === 'end' ? Math.max(last - placement.page, 0) : Math.min(placement.page, last);
}

/** 0-based page the companion date box lands on (defaults to the signature page). */
export function resolveDatePageIndex(placement, pageCount) {
  if (placement?.date?.page != null) {
    return resolvePageIndex({ page: placement.date.page, anchor: placement.date.anchor || 'start' }, pageCount);
  }
  return resolvePageIndex(placement, pageCount);
}

/**
 * The pages a placement resolves to in a document with `pageCount` pages: 0-based and 1-based,
 * for the signature and (when the placement carries a `date` box) the companion date. Returns
 * `null` when there is no placement or no page count, so callers can spread it into a response.
 */
export function resolvePlacementPages(placement, pageCount) {
  if (!placement || !pageCount) return null;
  const resolvedPage = resolvePageIndex(placement, pageCount);
  const resolvedDatePage = resolveDatePageIndex(placement, pageCount);
  return {
    resolvedPage,
    resolvedPageNumber: resolvedPage + 1,
    ...(placement.date ? { resolvedDatePage, resolvedDatePageNumber: resolvedDatePage + 1 } : {}),
  };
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

/** Orthogonal inverse of toUserSpace: map a PDF user-space point into the visual frame (bottom-left origin). */
export function fromUserSpace([a, b, c, d, e, f], [ux, uy]) {
  const dx = ux - e;
  const dy = uy - f;
  return [a * dx + b * dy, c * dx + d * dy];
}

/** Convert a PDF user-space rect [x1, y1, x2, y2] into top-left visual fractions { x, y, w, h }. */
export function userRectToFractions(frame, [x1, y1, x2, y2]) {
  const [u1, v1] = fromUserSpace(frame.matrix, [x1, y1]);
  const [u2, v2] = fromUserSpace(frame.matrix, [x2, y2]);
  const uMin = Math.min(u1, u2);
  const uMax = Math.max(u1, u2);
  const vMin = Math.min(v1, v2);
  const vMax = Math.max(v1, v2);
  return {
    x: uMin / frame.width,
    y: (frame.height - vMax) / frame.height,
    w: (uMax - uMin) / frame.width,
    h: (vMax - vMin) / frame.height,
  };
}
