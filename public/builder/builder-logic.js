// Pure PDF coordinate geometry & form-definition helpers shared by /builder/builder.js and Node tests. No DOM access.

export const MIN_RECT_PT = 6;
export const MIN_RADIUS_PT = 2.5;
export const DEFAULT_ELLIPSE_RX = 6.5;
export const DEFAULT_ELLIPSE_RY = 4.5;

export const BUILDER_WIDGETS = Object.freeze([
  'text',
  'multiline',
  'date',
  'integer',
  'checkbox',
  'signature',
  'choice',
  'select',
  'radio',
]);

export const BUILDER_ALIGNMENTS = Object.freeze(['left', 'center', 'right']);
export const BUILDER_FORMATS = Object.freeze(['decimal', 'TENTHS', 'hh:mm']);

const FORM_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const roundPt = (n) => Math.round(Number(n) * 10) / 10;

export function screenToPdfPoint(sx, sy, pageHeight, scale) {
  const safeScale = Math.max(Number(scale) || 1, 0.01);
  return {
    x: roundPt(sx / safeScale),
    y: roundPt(pageHeight - sy / safeScale),
  };
}

export function pdfRectToScreen(rect, pageHeight, scale) {
  const [x, y, w, h] = rect || [0, 0, MIN_RECT_PT, MIN_RECT_PT];
  const s = Number(scale) || 1;
  return {
    left: x * s,
    top: (pageHeight - (y + h)) * s,
    width: w * s,
    height: h * s,
  };
}

export function clampPdfRect(rect, pageWidth, pageHeight) {
  const pw = Math.max(Number(pageWidth) || MIN_RECT_PT, MIN_RECT_PT);
  const ph = Math.max(Number(pageHeight) || MIN_RECT_PT, MIN_RECT_PT);
  const [rx, ry, rw, rh] = rect || [0, 0, MIN_RECT_PT, MIN_RECT_PT];
  const w = Math.min(Math.max(Number(rw) || MIN_RECT_PT, MIN_RECT_PT), pw);
  const h = Math.min(Math.max(Number(rh) || MIN_RECT_PT, MIN_RECT_PT), ph);
  const x = Math.min(Math.max(Number(rx) || 0, 0), pw - w);
  const y = Math.min(Math.max(Number(ry) || 0, 0), ph - h);
  return [roundPt(x), roundPt(y), roundPt(w), roundPt(h)];
}

export function screenDragToPdfRect(x0, y0, x1, y1, pageWidth, pageHeight, scale) {
  const s = Math.max(Number(scale) || 1, 0.01);
  const minX = Math.min(x0, x1) / s;
  const maxX = Math.max(x0, x1) / s;
  const topPx = Math.min(y0, y1) / s;
  const botPx = Math.max(y0, y1) / s;
  const x = minX;
  const y = pageHeight - botPx;
  const w = maxX - minX;
  const h = botPx - topPx;
  return clampPdfRect([x, y, w, h], pageWidth, pageHeight);
}

export function pdfEllipseToScreen(circle, pageHeight, scale) {
  const s = Number(scale) || 1;
  const cxPx = (circle?.cx || 0) * s;
  const cyPx = (pageHeight - (circle?.cy || 0)) * s;
  const rxPx = (circle?.rx ?? DEFAULT_ELLIPSE_RX) * s;
  const ryPx = (circle?.ry ?? DEFAULT_ELLIPSE_RY) * s;
  return {
    cx: cxPx,
    cy: cyPx,
    rx: rxPx,
    ry: ryPx,
    left: cxPx - rxPx,
    top: cyPx - ryPx,
    width: rxPx * 2,
    height: ryPx * 2,
  };
}

export function clampPdfEllipse(circle, pageWidth, pageHeight) {
  const pw = Math.max(Number(pageWidth) || MIN_RADIUS_PT * 2, MIN_RADIUS_PT * 2);
  const ph = Math.max(Number(pageHeight) || MIN_RADIUS_PT * 2, MIN_RADIUS_PT * 2);
  const rx = Math.min(Math.max(Number(circle?.rx) || MIN_RADIUS_PT, MIN_RADIUS_PT), pw / 2);
  const ry = Math.min(Math.max(Number(circle?.ry) || MIN_RADIUS_PT, MIN_RADIUS_PT), ph / 2);
  const cx = Math.min(Math.max(Number(circle?.cx) || rx, rx), pw - rx);
  const cy = Math.min(Math.max(Number(circle?.cy) || ry, ry), ph - ry);
  return { cx: roundPt(cx), cy: roundPt(cy), rx: roundPt(rx), ry: roundPt(ry) };
}

export function screenDragToPdfEllipse(x0, y0, x1, y1, pageWidth, pageHeight, scale) {
  if (Math.hypot(x1 - x0, y1 - y0) < 4) {
    const pt = screenToPdfPoint(x1, y1, pageHeight, scale);
    return clampPdfEllipse({ cx: pt.x, cy: pt.y, rx: DEFAULT_ELLIPSE_RX, ry: DEFAULT_ELLIPSE_RY }, pageWidth, pageHeight);
  }
  const [x, y, w, h] = screenDragToPdfRect(x0, y0, x1, y1, pageWidth, pageHeight, scale);
  const rx = Math.max(w / 2, MIN_RADIUS_PT);
  const ry = Math.max(h / 2, MIN_RADIUS_PT);
  return clampPdfEllipse({ cx: x + w / 2, cy: y + h / 2, rx, ry }, pageWidth, pageHeight);
}

export function movePdfRect(rect, dxPt, dyPt, pageWidth, pageHeight) {
  const [x, y, w, h] = rect || [0, 0, MIN_RECT_PT, MIN_RECT_PT];
  return clampPdfRect([x + dxPt, y + dyPt, w, h], pageWidth, pageHeight);
}

export function resizePdfRect(rect, handle, dxPt, dyPt, pageWidth, pageHeight) {
  const pw = Math.max(Number(pageWidth) || MIN_RECT_PT, MIN_RECT_PT);
  const ph = Math.max(Number(pageHeight) || MIN_RECT_PT, MIN_RECT_PT);
  let left = rect[0];
  let bottom = rect[1];
  let right = rect[0] + rect[2];
  let top = rect[1] + rect[3];
  const h = String(handle || 'se');

  if (h.includes('w')) left = Math.min(Math.max(0, left + dxPt), right - MIN_RECT_PT);
  if (h.includes('e')) right = Math.max(Math.min(pw, right + dxPt), left + MIN_RECT_PT);
  if (h.includes('s')) bottom = Math.min(Math.max(0, bottom + dyPt), top - MIN_RECT_PT);
  if (h.includes('n')) top = Math.max(Math.min(ph, top + dyPt), bottom + MIN_RECT_PT);

  return [roundPt(left), roundPt(bottom), roundPt(right - left), roundPt(top - bottom)];
}

export function movePdfEllipse(circle, dxPt, dyPt, pageWidth, pageHeight) {
  return clampPdfEllipse(
    {
      ...circle,
      cx: (circle?.cx || 0) + dxPt,
      cy: (circle?.cy || 0) + dyPt,
    },
    pageWidth,
    pageHeight,
  );
}

export function resizePdfEllipse(circle, handle, dxPt, dyPt, pageWidth, pageHeight) {
  const h = String(handle || 'se');
  const signX = h.includes('e') ? 1 : -1;
  const signY = h.includes('n') ? 1 : -1;
  return clampPdfEllipse(
    {
      cx: circle.cx,
      cy: circle.cy,
      rx: Math.max((circle.rx ?? DEFAULT_ELLIPSE_RX) + signX * dxPt, MIN_RADIUS_PT),
      ry: Math.max((circle.ry ?? DEFAULT_ELLIPSE_RY) + signY * dyPt, MIN_RADIUS_PT),
    },
    pageWidth,
    pageHeight,
  );
}

export function boundingRectFromEllipses(ellipses, pad = 2) {
  const valid = (ellipses || []).filter((e) => e && Number.isFinite(e.cx) && Number.isFinite(e.cy));
  if (!valid.length) return [0, 0, MIN_RECT_PT, MIN_RECT_PT];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const e of valid) {
    const rx = Number.isFinite(e.rx) ? e.rx : DEFAULT_ELLIPSE_RX;
    const ry = Number.isFinite(e.ry) ? e.ry : DEFAULT_ELLIPSE_RY;
    minX = Math.min(minX, e.cx - rx);
    minY = Math.min(minY, e.cy - ry);
    maxX = Math.max(maxX, e.cx + rx);
    maxY = Math.max(maxY, e.cy + ry);
  }
  const x = Math.max(0, minX - pad);
  const y = Math.max(0, minY - pad);
  const w = Math.max(MIN_RECT_PT, maxX - x + pad);
  const h = Math.max(MIN_RECT_PT, maxY - y + pad);
  return [roundPt(x), roundPt(y), roundPt(w), roundPt(h)];
}

export function validateFormIdInput(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!FORM_ID_RE.test(value)) {
    return {
      ok: false,
      field: 'uploadFormId',
      message: 'Form ID must be 1–64 lowercase letters, digits, or hyphens (starting with a letter or digit).',
    };
  }
  return { ok: true, value };
}

export function slugifyFormIdFromTitle(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

const GENERIC_FIELD_STEMS = new Set([
  'text',
  'multiline',
  'date',
  'integer',
  'checkbox',
  'signature',
  'choice',
  'select',
  'radio',
  'check',
  'data_field',
  'field',
]);

/** Returns true when a field still has its auto-generated placeholder name (e.g. `text`, `date_2`, `signature`). */
export function isGenericFieldName(name) {
  const clean = String(name ?? '').trim().toLowerCase();
  const stem = clean.replace(/_\d+$/, '');
  return GENERIC_FIELD_STEMS.has(stem);
}

export function slugifyFieldName(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'field';
  return /^[a-z]/.test(cleaned) ? cleaned : `f_${cleaned}`;
}

export function nextUniqueFieldName(base, existingFields = []) {
  const stem = slugifyFieldName(base);
  const used = new Set((existingFields || []).map((f) => f?.name).filter(Boolean));
  if (!used.has(stem)) return stem;
  let n = 2;
  while (used.has(`${stem}_${n}`)) n++;
  return `${stem}_${n}`;
}

function humanizeFieldLabel(name) {
  return name
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export function createOverlayField({ widget = 'text', page = 0, rect, existingFields = [], section = 'general' }) {
  const safeWidget = BUILDER_WIDGETS.includes(widget) ? widget : 'text';
  const name = nextUniqueFieldName(safeWidget === 'signature' ? 'signature' : safeWidget, existingFields);
  const label = humanizeFieldLabel(name);
  const cleanRect = [roundPt(rect[0]), roundPt(rect[1]), roundPt(rect[2]), roundPt(rect[3])];
  const field = {
    name,
    label,
    type: 'input',
    widget: safeWidget,
    source: 'overlay',
    section,
    page,
    rect: cleanRect,
  };
  if (safeWidget === 'multiline') {
    field.lines = 3;
    field.fontSize = 8;
  } else if (safeWidget === 'integer') {
    field.min = 0;
  } else if (safeWidget === 'choice') {
    const cx = roundPt(cleanRect[0] + cleanRect[2] / 2);
    const cy = roundPt(cleanRect[1] + cleanRect[3] / 2);
    field.options = [{ value: 'OPT1', cx, cy, rx: DEFAULT_ELLIPSE_RX, ry: DEFAULT_ELLIPSE_RY }];
  } else if (safeWidget === 'select' || safeWidget === 'radio') {
    field.options = [{ value: 'OPT1', label: 'Option 1' }];
  }
  return field;
}

export function createCircledCheckboxField({ page = 0, circle, existingFields = [], section = 'general' }) {
  const name = nextUniqueFieldName('check', existingFields);
  const label = humanizeFieldLabel(name);
  const cleanCircle = {
    cx: roundPt(circle.cx),
    cy: roundPt(circle.cy),
    rx: roundPt(circle.rx ?? DEFAULT_ELLIPSE_RX),
    ry: roundPt(circle.ry ?? DEFAULT_ELLIPSE_RY),
  };
  return {
    name,
    label,
    type: 'input',
    widget: 'checkbox',
    source: 'overlay',
    section,
    page,
    rect: boundingRectFromEllipses([cleanCircle], 1),
    circle: cleanCircle,
  };
}

export function createChoiceWithEllipse({ page = 0, circle, existingFields = [], section = 'general', value = 'OPT1' }) {
  const name = nextUniqueFieldName('choice', existingFields);
  const label = humanizeFieldLabel(name);
  const cleanCircle = {
    value: String(value || 'OPT1'),
    cx: roundPt(circle.cx),
    cy: roundPt(circle.cy),
    rx: roundPt(circle.rx ?? DEFAULT_ELLIPSE_RX),
    ry: roundPt(circle.ry ?? DEFAULT_ELLIPSE_RY),
  };
  return {
    name,
    label,
    type: 'input',
    widget: 'choice',
    source: 'overlay',
    section,
    page,
    rect: boundingRectFromEllipses([cleanCircle], 2),
    options: [cleanCircle],
  };
}

export function addChoiceOptionEllipse(field, circle, value) {
  const options = Array.isArray(field.options) ? field.options : [];
  let nextVal = typeof value === 'string' && value.trim() ? value.trim() : '';
  if (!nextVal) {
    const used = new Set(options.map((o) => String(o?.value || '')));
    let n = options.length + 1;
    while (used.has(`OPT${n}`)) n++;
    nextVal = `OPT${n}`;
  }
  const cleanOpt = {
    value: nextVal,
    cx: roundPt(circle.cx),
    cy: roundPt(circle.cy),
    rx: roundPt(circle.rx ?? DEFAULT_ELLIPSE_RX),
    ry: roundPt(circle.ry ?? DEFAULT_ELLIPSE_RY),
  };
  options.push(cleanOpt);
  field.options = options;
  const withCoords = options.filter((o) => Number.isFinite(o.cx) && Number.isFinite(o.cy));
  if (withCoords.length) {
    field.rect = boundingRectFromEllipses(withCoords, 2);
  }
  return cleanOpt;
}

export function ensureSerialStamp(def, { page = 0, rect }) {
  const cleanRect = [roundPt(rect[0]), roundPt(rect[1]), roundPt(rect[2]), roundPt(rect[3])];
  if (!def.serial || typeof def.serial !== 'object') {
    def.serial = {
      scheme: 'global',
      prefix: '',
      padding: 6,
      startNumber: 1,
      stamp: { page, rect: cleanRect },
    };
  } else {
    def.serial.stamp = { page, rect: cleanRect };
  }
  return def.serial.stamp;
}

export function duplicateFieldArray(
  field,
  { count = 1, dxPt = 0, dyPt = 0, startIndex = 2, namePattern = '', labelPattern = '', pageWidth = 792, pageHeight = 612, existingFields = [] },
) {
  const total = Math.min(Math.max(Math.floor(Number(count) || 0), 1), 50);
  const start = Number.isFinite(Number(startIndex)) ? Math.floor(Number(startIndex)) : 2;
  const usedList = [...(existingFields || [])];
  const created = [];

  for (let i = 1; i <= total; i++) {
    const n = start + i - 1;
    const rawName = namePattern && namePattern.includes('{n}') ? namePattern.replace(/\{n\}/g, String(n)) : `${field.name}_${n}`;
    const nextName = nextUniqueFieldName(rawName, usedList);
    const nextLabel =
      labelPattern && labelPattern.includes('{n}') ? labelPattern.replace(/\{n\}/g, String(n)) : `${field.label || field.name} ${n}`;
    const clone = structuredClone(field);
    clone.name = nextName;
    clone.label = nextLabel;

    if (clone.source === 'overlay' && Array.isArray(clone.rect)) {
      clone.rect = movePdfRect(clone.rect, i * dxPt, i * dyPt, pageWidth, pageHeight);
    }
    if (clone.circle) {
      clone.circle = movePdfEllipse(clone.circle, i * dxPt, i * dyPt, pageWidth, pageHeight);
    }
    if (Array.isArray(clone.options)) {
      clone.options = clone.options.map((opt) =>
        Number.isFinite(opt?.cx) && Number.isFinite(opt?.cy)
          ? { ...opt, ...movePdfEllipse(opt, i * dxPt, i * dyPt, pageWidth, pageHeight) }
          : opt,
      );
    }
    if (clone.grid && typeof clone.grid === 'object' && typeof clone.grid.leg === 'number') {
      clone.grid = { ...clone.grid, leg: n };
    }

    usedList.push(clone);
    created.push(clone);
  }
  return created;
}

export const DEFAULT_SIGNING_INTENT =
  'I intend to execute this electronic signature and confirm the entered information is accurate.';

/**
 * Keep `def.signing` synchronized with signature fields in the Visual Builder.
 * - When a signature field is added or converted to `signature`, automatically enable PIN-backed
 *   signing unless the form uses `stages`, already has a valid signing field, or explicitly opted out (`signing === null`).
 * - When a signature field is removed or changed away from `signature`, reassign `def.signing.field`
 *   to another remaining signature field or remove `def.signing` if none remain.
 */
export function syncDefaultSigning(def) {
  if (!def || typeof def !== 'object') return def;
  if (Array.isArray(def.stages) && def.stages.length > 0) return def;
  const sigFields = (def.fields || []).filter((f) => f && f.widget === 'signature' && f.type !== 'calculated');
  if (!sigFields.length) {
    if (def.signing !== undefined) delete def.signing;
    return def;
  }
  if (def.signing === null || def.signing === false) {
    return def;
  }
  if (def.signing && typeof def.signing === 'object') {
    if (!sigFields.some((f) => f.name === def.signing.field)) {
      def.signing = { ...def.signing, field: sigFields[0].name };
    }
    return def;
  }
  def.signing = {
    field: sigFields[0].name,
    requirePin: true,
    intent: DEFAULT_SIGNING_INTENT,
  };
  return def;
}

export function formatFormJson(def) {
  const { fields = [], ...head } = def || {};
  const headJson = JSON.stringify(head, null, 2).replace(/\n}$/, '');
  const fieldsJson = fields.map((f) => `    ${JSON.stringify(f)}`).join(',\n');
  return `${headJson},\n  "fields": [\n${fieldsJson}\n  ]\n}\n`;
}

export function validateBuilderDraft(def) {
  const errors = [];
  if (!def || typeof def !== 'object') return { ok: false, errors: ['Form definition must be an object'] };
  if (!String(def.title || '').trim()) errors.push('Form title is required');
  if (!Array.isArray(def.fields)) {
    errors.push('fields must be an array');
    return { ok: false, errors };
  }
  const names = new Set();
  for (const [i, f] of def.fields.entries()) {
    const where = `fields[${i}] (${f?.name || 'unnamed'})`;
    if (!f?.name || !String(f.name).trim()) errors.push(`${where}: name is required`);
    else if (names.has(f.name)) errors.push(`${where}: duplicate field name "${f.name}"`);
    names.add(f?.name);
    if (f?.source === 'overlay' && (!Array.isArray(f.rect) || f.rect.length !== 4 || f.rect[2] <= 0 || f.rect[3] <= 0)) {
      errors.push(`${where}: overlay fields require positive [x, y, w, h] rect`);
    }
    if (['choice', 'radio', 'select'].includes(f?.widget) && (!Array.isArray(f.options) || !f.options.length)) {
      errors.push(`${where}: ${f.widget} requires at least one option`);
    }
  }
  if (def.signing !== undefined && def.signing !== null && def.signing !== false) {
    const sig = def.fields.find((f) => f.name === def.signing?.field);
    if (!sig || sig.widget !== 'signature') errors.push('signing.field must reference a signature field');
  }
  if (def.serial && def.serial.inheritFromParent !== true) {
    if (!Array.isArray(def.serial.stamp?.rect) || def.serial.stamp.rect.length !== 4) {
      errors.push('serial.stamp.rect must be [x, y, w, h]');
    }
    if (def.serial.scheme !== 'global' && !names.has(def.serial.scopeField)) {
      errors.push(`serial.scopeField "${def.serial.scopeField || ''}" must reference an existing field`);
    }
  }
  return { ok: errors.length === 0, errors };
}
