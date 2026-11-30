import { PDFDocument, StandardFonts, rgb, PDFTextField, PDFCheckBox, PDFRadioGroup, PDFRef, PDFName } from 'pdf-lib';
import { acroNamesOf, decodePngDataUrl } from '../forms/values.js';

const INK = rgb(0.05, 0.1, 0.45);
const PADDING = 1.5;

/**
 * Fill a form template and return the rendered PDF bytes.
 *
 * Fields with source "acroform" are written into the template's named AcroForm
 * fields; fields with source "overlay" are drawn at their rect (PDF points,
 * origin bottom-left). Signatures are PNG data URLs fitted into their rect.
 */
export async function fillPdf(form, values, { now = new Date() } = {}) {
  const { def, templateBytes } = form;
  const doc = await PDFDocument.load(templateBytes);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const charset = new Set(font.getCharacterSet());
  const sanitize = (s) => [...s].map((ch) => (charset.has(ch.codePointAt(0)) ? ch : '?')).join('');
  const acro = def.fields.some((f) => f.source === 'acroform') ? doc.getForm() : null;
  const warnings = [];
  const signatures = [];

  for (const field of def.fields) {
    const value = values[field.name];
    if (field.source === 'data' || value === undefined || value === '' || value === false) continue;

    if (field.widget === 'signature') {
      let at = { page: field.page || 0, rect: field.rect };
      if (field.source === 'acroform') {
        const target = acro.getField(acroNamesOf(field)[0]);
        at = acroRect(doc, target);
        // An unflattened widget annotation would render above the drawn image.
        acro.removeField(target);
      }
      signatures.push({ at, value });
      continue;
    }

    if (field.source === 'acroform') {
      for (const name of acroNamesOf(field)) fillAcroField(acro.getField(name), field, value, sanitize);
      continue;
    }

    const page = doc.getPage(field.page || 0);
    const opts = { font, sanitize, warnings };
    if (field.widget === 'checkbox' && field.circle) drawEllipseAt(page, field.circle);
    else if (field.widget === 'checkbox') drawCheck(page, field, font);
    else if (field.widget === 'multiline') drawMultiline(page, field, value, opts);
    else if (field.widget === 'choice' && drawChoice(page, field, value)) continue;
    else drawFitted(page, field, value, opts);
  }

  if (acro) {
    acro.updateFieldAppearances(font);
    if (def.flatten !== false) {
      acro.flatten();
      pruneDanglingAnnots(doc);
    }
  }

  // Drawn last so flattened field appearances (opaque backgrounds) can't cover them.
  for (const { at, value } of signatures) await drawSignature(doc, at, value);

  doc.setTitle(def.title);
  doc.setProducer('Ready 4 Forms');
  doc.setCreator(`ready-for-forms/${def.id}@${def.version || 1}`);
  doc.setModificationDate(now);
  const bytes = await doc.save();
  return { bytes, warnings };
}

/** pdf-lib's flatten() can delete widget objects while leaving them in /Annots. */
function pruneDanglingAnnots(doc) {
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const ref = annots.get(i);
      if (ref instanceof PDFRef && !doc.context.lookup(ref)) annots.remove(i);
    }
    if (annots.size() === 0) page.node.delete(PDFName.of('Annots'));
  }
}

function fillAcroField(target, field, value, sanitize) {
  if (target instanceof PDFCheckBox) {
    if (value === true) target.check();
    else target.uncheck();
  } else if (target instanceof PDFRadioGroup) {
    const option = field.options.find((o) => o.value === value);
    target.select(option ? option.acroValue : String(value));
  } else if (target instanceof PDFTextField) {
    target.setText(sanitize(String(value)));
  } else {
    throw new Error(`Unsupported AcroForm field type for ${field.name}`);
  }
}

function acroRect(doc, target) {
  const widget = target.acroField.getWidgets()[0];
  const { x, y, width, height } = widget.getRectangle();
  const pageRef = widget.P();
  const pageIndex = pageRef ? doc.getPages().findIndex((p) => p.ref === pageRef) : 0;
  return { page: Math.max(pageIndex, 0), rect: [x, y, width, height] };
}

async function drawSignature(doc, { page, rect }, dataUrl) {
  const png = await doc.embedPng(decodePngDataUrl(dataUrl));
  const [x, y, w, h] = rect;
  const scale = Math.min(w / png.width, h / png.height);
  const dw = png.width * scale;
  const dh = png.height * scale;
  doc.getPage(page).drawImage(png, { x: x + (w - dw) / 2, y: y + (h - dh) / 2, width: dw, height: dh });
}

/** Single-line text, shrunk down to minFontSize to fit the rect width, vertically centered. */
function drawFitted(page, field, value, { font, sanitize, warnings }) {
  const [x, y, w, h] = field.rect;
  const text = sanitize(String(value).replace(/\s+/g, ' '));
  const maxWidth = w - PADDING * 2;
  const minSize = field.minFontSize || 5;
  let size = field.fontSize || Math.min(10, h * 0.7);
  while (size > minSize && font.widthOfTextAtSize(text, size) > maxWidth) size -= 0.25;

  let out = text;
  if (font.widthOfTextAtSize(out, size) > maxWidth) {
    while (out.length > 1 && font.widthOfTextAtSize(`${out}…`, size) > maxWidth) out = out.slice(0, -1);
    out = `${out}…`;
    warnings.push(`${field.name} truncated to fit`);
  }
  const textWidth = font.widthOfTextAtSize(out, size);
  const align = field.align || 'left';
  const tx = align === 'center' ? x + (w - textWidth) / 2 : align === 'right' ? x + w - PADDING - textWidth : x + PADDING;
  const ty = y + (h - font.heightAtSize(size, { descender: false })) / 2;
  page.drawText(out, { x: tx, y: ty, size, font, color: INK });
}

/** Word-wrapped text laid onto `lines` evenly spaced rows (e.g. ruled remarks lines). */
function drawMultiline(page, field, value, { font, sanitize, warnings }) {
  const [x, y, w, h] = field.rect;
  const size = field.fontSize || 8;
  const lineCount = field.lines || Math.max(1, Math.floor(h / (size * 1.3)));
  const lineHeight = h / lineCount;
  const maxWidth = w - PADDING * 2;

  const lines = [];
  for (const para of sanitize(value).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = word;
      while (font.widthOfTextAtSize(line, size) > maxWidth) {
        let cut = line.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > maxWidth) cut--;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    lines.push(line);
  }
  if (lines.length > lineCount) warnings.push(`${field.name} truncated to ${lineCount} lines`);

  const textHeight = font.heightAtSize(size, { descender: false });
  lines.slice(0, lineCount).forEach((line, i) => {
    const rowBottom = y + h - lineHeight * (i + 1);
    page.drawText(line, { x: x + PADDING, y: rowBottom + (lineHeight - textHeight) / 2, size, font, color: INK });
  });
}

/**
 * Circle each printed option whose value appears in the submitted value
 * (comma/space separated; single-select fields arrive as exactly one option).
 * Returns false when nothing matched so the caller can fall back to drawing the raw text.
 */
function drawChoice(page, field, value) {
  const tokens = new Set(
    String(value)
      .split(/[\s,/]+/)
      .map((t) => t.trim().toUpperCase())
      .filter(Boolean),
  );
  const matches = field.options.filter((o) => tokens.has(String(o.value).toUpperCase()));
  if (!matches.length) return false;
  for (const o of matches) drawEllipseAt(page, o);
  return true;
}

function drawEllipseAt(page, { cx, cy, rx = 6, ry = 5 }) {
  page.drawEllipse({ x: cx, y: cy, xScale: rx, yScale: ry, borderColor: INK, borderWidth: 0.9 });
}

function drawCheck(page, field, font) {
  const [x, y, w, h] = field.rect;
  const size = Math.min(w, h) * 0.9;
  const tw = font.widthOfTextAtSize('X', size);
  page.drawText('X', { x: x + (w - tw) / 2, y: y + (h - font.heightAtSize(size, { descender: false })) / 2, size, font, color: INK });
}
