// Shared declarative form layout compiler (Issue #84 Phase 1B).
//
// Compiles a compact authoring spec (forms/starter-specs/*.mjs) into a
// deterministic US Letter PDF template + a Ready 4 Forms `form.json`
// definition that passes validateFormDefinition() and verifyTemplate().
// Future Phase 2/3 starter forms should be authored as specs and compiled
// with scripts/build-starter-forms.mjs — never with hand-coded PDF
// coordinates.
//
// Zero new dependencies: Node built-ins + pdf-lib only.

import { createHash } from 'node:crypto';
import { PDFDocument, StandardFonts, rgb, TextAlignment } from 'pdf-lib';
import { compileForm, validateFormDefinition, verifyTemplate } from '../../src/forms/registry.js';
import { FORMULA_FORMATS, parseFormula } from '../../src/forms/formulas.js';

export const PAGE_WIDTH = 612;
export const PAGE_HEIGHT = 792;
export const PAGE_MARGIN = 36;
export const CONTENT_W = PAGE_WIDTH - PAGE_MARGIN * 2; // 540
export const SERIAL_STAMP_RECT = [448, 728, 128, 22];
export const FIXED_TIMESTAMP = new Date('2026-01-01T00:00:00.000Z');

const CONTENT_BOTTOM = 44;
const FOOTER_Y = 24;
const BANNER_Y = 708;
const BANNER_H = 60;
const SECTION_HEADER_H = 18;
const SECTION_TOP_GAP = 12;
const SECTION_AFTER_HEADER = 6;
const CONT_BAR_H = 22;
const LABEL_H = 11;
const ROW_GAP = 10;
const GUTTER = 10;
const TABLE_NUM_W = 26;
const TABLE_HEADER_H = 18;
const TABLE_ROW_H = 20;
const SIGNATURE_H = 46;
const RADIO_LINE_H = 16;
const LINE_H = 11.5;
const PARA_GAP = 5;

const NAVY = rgb(0.08, 0.16, 0.3);
const BORDER = rgb(0.55, 0.6, 0.68);
const LIGHT_BG = rgb(0.95, 0.96, 0.98);
const WHITE = rgb(1, 1, 1);
const TEXT = rgb(0.1, 0.12, 0.16);
const MUTED = rgb(0.35, 0.4, 0.48);
const SUBTITLE = rgb(0.82, 0.87, 0.95);

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const FIELD_NAME_RE = /^[a-z][a-z0-9_]*$/;
const STAGE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SPEC_WIDGETS = new Set([
  'text',
  'date',
  'select',
  'multiline',
  'checkbox',
  'radio',
  'signature',
  'number',
  'calculated',
]);

// Glyphs the embedded Helvetica (WinAnsi) charset cannot encode, mapped to
// safe ASCII so pdf-lib never throws on static label/notice text.
const GLYPH_REPLACEMENTS = {
  '→': '->',
  '←': '<-',
  '⇒': '=>',
  '✓': '[x]',
  '✔': '[x]',
  '☐': '[ ]',
  '☑': '[x]',
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function slugify(value) {
  const slug = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'section';
}

/** Make a string safe for the embedded Helvetica charset (WinAnsi). */
export function makeSanitizer(font) {
  const charset = new Set(font.getCharacterSet());
  return (value) => {
    let out = '';
    for (const ch of String(value)) {
      const pre = GLYPH_REPLACEMENTS[ch];
      out += pre !== undefined ? pre : (charset.has(ch.codePointAt(0)) ? ch : '?');
    }
    return out;
  };
}

/** Word-wrap text to maxWidth; hard-breaks over-long words. */
export function wrapText(font, text, size, maxWidth) {
  const lines = [];
  for (const para of String(text).split('\n')) {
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
        while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > maxWidth) cut -= 1;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    lines.push(line);
  }
  return lines;
}

/** Truncate text (with a "..." suffix) so it fits maxWidth at the given size. */
export function truncateToWidth(font, text, size, maxWidth) {
  const value = String(text);
  if (font.widthOfTextAtSize(value, size) <= maxWidth) return value;
  let out = value;
  while (out.length > 1 && font.widthOfTextAtSize(`${out}...`, size) > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}...`;
}

/**
 * Rewrite row-local column references in a table column formula so they point
 * at the row-qualified AcroForm names (ROUND(qty * rate, 2) ->
 * ROUND(item1_qty * item1_rate, 2)) without touching function names,
 * wildcards (item*_total), or already-qualified names (item1_qty).
 */
export function rewriteRowFormula(formula, prefix, rowNum, columnKeys) {
  return String(formula).replace(/([A-Za-z_][A-Za-z0-9_]*)([(*]?)/g, (match, ident, tail) => {
    if (tail) return match; // function call or wildcard pattern — leave alone
    return columnKeys.has(ident) ? `${prefix}${rowNum}_${ident}` : match;
  });
}
function normalizeOptions(raw, { name, kind, errors }) {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push(`field "${name}": ${kind} requires a non-empty "options" array`);
    return undefined;
  }
  const options = [];
  raw.forEach((entry, index) => {
    if (typeof entry === 'string') {
      options.push(kind === 'radio' ? { value: entry, label: entry, acroValue: entry } : { value: entry, label: entry });
      return;
    }
    if (!isPlainObject(entry)) {
      errors.push(`field "${name}": options[${index}] must be a string or { value, label } object`);
      return;
    }
    const value = entry.value !== undefined ? String(entry.value) : String(entry.label ?? '');
    const label = String(entry.label ?? entry.value ?? '');
    if (!value && !label) {
      errors.push(`field "${name}": options[${index}] needs a value or label`);
      return;
    }
    if (kind === 'radio') {
      const acroValue = entry.acroValue !== undefined ? String(entry.acroValue) : value || label;
      options.push({ value: value || label, label: label || value, acroValue });
    } else {
      options.push({ value: value || label, label: label || value });
    }
  });
  if (kind === 'radio') {
    const seen = new Set();
    for (const option of options) {
      if (seen.has(option.acroValue)) {
        errors.push(`field "${name}": duplicate radio acroValue "${option.acroValue}"`);
      }
      seen.add(option.acroValue);
    }
  }
  return options.length > 0 ? options : undefined;
}

function normalizeFormulaBits(raw, { name, errors, field }) {
  if (raw.format !== undefined) {
    if (!FORMULA_FORMATS.includes(raw.format)) {
      errors.push(`field "${name}": format must be one of ${FORMULA_FORMATS.join(', ')}`);
    } else {
      field.format = raw.format;
    }
  }
  if (raw.precision !== undefined) {
    if (!Number.isInteger(raw.precision) || raw.precision < 0 || raw.precision > 6) {
      errors.push(`field "${name}": precision must be an integer 0..6`);
    } else {
      field.precision = raw.precision;
    }
  }
}

function checkFormula(formula, { name, errors }) {
  if (typeof formula !== 'string' || !formula.trim()) {
    errors.push(`field "${name}": calculated fields require a non-empty "formula"`);
    return false;
  }
  try {
    parseFormula(formula);
  } catch (err) {
    errors.push(`field "${name}": invalid formula — ${err.message}`);
    return false;
  }
  return true;
}

/**
 * Normalize one authoring field spec into { pub, layout } where pub is the
 * emitted form.json field definition and layout drives PDF rendering.
 */
function normalizeFieldSpec(raw, { where, sectionId, names, errors }) {
  if (!isPlainObject(raw)) {
    errors.push(`${where}: field must be an object`);
    return undefined;
  }
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (!FIELD_NAME_RE.test(name)) {
    errors.push(`${where}: field name "${name}" must match /^[a-z][a-z0-9_]*$/`);
    return undefined;
  }
  if (names.has(name)) {
    errors.push(`${where}: duplicate field name "${name}"`);
    return undefined;
  }
  names.add(name);

  const widgetIn = raw.widget === undefined ? 'text' : raw.widget;
  if (!SPEC_WIDGETS.has(widgetIn)) {
    errors.push(`${where}: field "${name}" has unknown widget "${widgetIn}"`);
    return undefined;
  }
  const label = raw.label === undefined ? name : String(raw.label);
  if (typeof raw.span !== 'undefined' && !(typeof raw.span === 'number' && raw.span > 0)) {
    errors.push(`field "${name}": span must be a positive number`);
  }
  const span = typeof raw.span === 'number' && raw.span > 0 ? raw.span : 1;

  const isCalculated = widgetIn === 'calculated' || raw.formula !== undefined;
  let type = 'input';
  let widget = 'text';
  let rightAlign = false;
  let height = 20;
  let options;

  if (isCalculated) {
    type = 'calculated';
    widget = 'text';
    const field = { name, label, type, widget, source: 'acroform', section: sectionId };
    if (checkFormula(raw.formula, { name, errors })) field.formula = raw.formula;
    normalizeFormulaBits(raw, { name, errors, field });
    const pub = { ...field };
    if (raw.required === true) pub.required = true;
    // Calculated values (totals, subtotals) read best right-aligned, like numerics.
    return { pub: stripUndefined(pub), layout: { kind: 'text', height, span, rightAlign: true, calculated: true } };
  }

  switch (widgetIn) {
    case 'text':
      widget = 'text';
      break;
    case 'number':
      widget = 'text';
      rightAlign = true;
      break;
    case 'date':
      widget = 'date';
      break;
    case 'select':
      widget = 'select';
      options = normalizeOptions(raw.options, { name, kind: 'select', errors });
      break;
    case 'multiline':
      widget = 'multiline';
      height = typeof raw.height === 'number' && raw.height > 0
        ? raw.height
        : (typeof raw.rows === 'number' && raw.rows > 0 ? 12 * raw.rows + 12 : 48);
      break;
    case 'checkbox':
      widget = 'checkbox';
      height = 14;
      break;
    case 'radio':
      widget = 'radio';
      options = normalizeOptions(raw.options, { name, kind: 'radio', errors });
      height = 16;
      break;
    case 'signature':
      widget = 'signature';
      height = SIGNATURE_H;
      break;
    default:
      break;
  }

  const pub = { name, label, type, widget, source: 'acroform', section: sectionId };
  if (raw.required === true) pub.required = true;
  if (options) pub.options = options;
  return { pub: stripUndefined(pub), layout: { kind: widget, height, span, rightAlign, calculated: false } };
}

function stripUndefined(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function normalizeTable(raw, { where, sectionId, names, errors }) {
  if (!isPlainObject(raw)) {
    errors.push(`${where}: table must be an object`);
    return undefined;
  }
  const prefix = raw.prefix === undefined ? 'item' : String(raw.prefix);
  if (!FIELD_NAME_RE.test(prefix)) {
    errors.push(`${where}: table prefix "${prefix}" must match /^[a-z][a-z0-9_]*$/`);
    return undefined;
  }
  const rowCount = raw.rows === undefined ? 3 : raw.rows;
  if (!Number.isInteger(rowCount) || rowCount < 1 || rowCount > 50) {
    errors.push(`${where}: table rows must be an integer 1..50`);
    return undefined;
  }
  if (!Array.isArray(raw.columns) || raw.columns.length === 0) {
    errors.push(`${where}: table requires a non-empty "columns" array`);
    return undefined;
  }
  const columnKeys = new Set();
  const columns = [];
  raw.columns.forEach((col, index) => {
    if (!isPlainObject(col) || typeof col.key !== 'string' || !FIELD_NAME_RE.test(col.key)) {
      errors.push(`${where}: columns[${index}].key must match /^[a-z][a-z0-9_]*$/`);
      return;
    }
    if (columnKeys.has(col.key)) {
      errors.push(`${where}: duplicate table column key "${col.key}"`);
      return;
    }
    columnKeys.add(col.key);
    const widgetIn = col.widget === undefined ? 'text' : col.widget;
    const calculated = widgetIn === 'calculated' || col.formula !== undefined;
    if (!SPEC_WIDGETS.has(widgetIn) || widgetIn === 'checkbox' || widgetIn === 'radio' || widgetIn === 'signature' || widgetIn === 'multiline') {
      errors.push(`${where}: table column "${col.key}" has unsupported widget "${widgetIn}"`);
      return;
    }
    const flex = col.flex === undefined ? 1 : col.flex;
    if (!(typeof flex === 'number' && flex > 0)) {
      errors.push(`${where}: table column "${col.key}" flex must be a positive number`);
      return;
    }
    const name = `${prefix}1_${col.key}`;
    const colSpec = {
      key: col.key,
      label: col.label === undefined ? col.key : String(col.label),
      widget: widgetIn,
      calculated,
      flex,
      required: col.required === true,
      options: undefined,
      formula: col.formula,
      format: col.format,
      precision: col.precision,
    };
    if (widgetIn === 'select') {
      colSpec.options = normalizeOptions(col.options, { name, kind: 'select', errors });
    }
    if (calculated) {
      if (typeof colSpec.formula !== 'string' || colSpec.formula.trim() === '') {
        errors.push(`${where}: table column "${col.key}" — calculated columns require a non-empty "formula"`);
        return;
      }
      const rewritten = rewriteRowFormula(colSpec.formula, prefix, 1, columnKeys);
      if (checkFormula(rewritten, { name, errors })) {
        colSpec.formula = rewritten;
      }
      normalizeFormulaBits(colSpec, { name, errors, field: colSpec });
    } else if (col.formula !== undefined) {
      errors.push(`${where}: table column "${col.key}" — formula is only valid on calculated columns`);
    }
    columns.push(colSpec);
  });
  if (columns.length === 0) return undefined;

  // Materialize per-row fields (row-major: item1_desc, item1_qty, ...).
  const fields = [];
  for (let rowNum = 1; rowNum <= rowCount; rowNum += 1) {
    for (const col of columns) {
      const name = `${prefix}${rowNum}_${col.key}`;
      if (names.has(name)) {
        errors.push(`${where}: duplicate field name "${name}"`);
        continue;
      }
      names.add(name);
      const pub = {
        name,
        label: `${col.label} #${rowNum}`,
        type: col.calculated ? 'calculated' : 'input',
        widget: col.calculated ? 'text' : (col.widget === 'number' ? 'text' : col.widget),
        source: 'acroform',
        section: sectionId,
      };
      if (col.required) pub.required = true;
      if (col.options) pub.options = col.options;
      if (col.calculated) {
        pub.formula = rewriteRowFormula(raw.columns.find((c) => c.key === col.key).formula, prefix, rowNum, columnKeys);
        if (col.format) pub.format = col.format;
        if (col.precision !== undefined) pub.precision = col.precision;
      }
      fields.push({
        pub: stripUndefined(pub),
        layout: {
          kind: 'tableCell',
          height: TABLE_ROW_H,
          span: 1,
          rightAlign: col.widget === 'number' || col.calculated,
          calculated: col.calculated,
        },
        table: { prefix, rowNum, colKey: col.key },
      });
    }
  }

  let summary = undefined;
  const summaryFields = [];
  if (raw.summaryRow !== undefined) {
    if (!Array.isArray(raw.summaryRow) || raw.summaryRow.length === 0) {
      errors.push(`${where}: table.summaryRow must be a non-empty array`);
    } else {
      const rows = [];
      raw.summaryRow.forEach((entry, index) => {
        const base = isPlainObject(entry) ? { ...entry } : { name: entry };
        if (base.widget === undefined) base.widget = base.formula !== undefined ? 'calculated' : 'number';
        const normalized = normalizeFieldSpec(base, { where: `${where}.summaryRow[${index}]`, sectionId, names, errors });
        if (normalized) {
          rows.push(normalized);
          summaryFields.push(normalized);
        }
      });
      if (rows.length > 0) summary = { rows: [planRowShape(rows)] };
    }
  }

  return { prefix, rowCount, columns, fields, summary, summaryFields };
}

/** Shared row-shape helper: compute placed x/widths + row height for a field list. */
function planRowShape(fields) {
  const totalSpan = fields.reduce((sum, f) => sum + f.layout.span, 0);
  const usable = CONTENT_W - GUTTER * (fields.length - 1);
  let x = PAGE_MARGIN;
  const placed = fields.map((f) => {
    const w = (usable * f.layout.span) / totalSpan;
    const slot = { field: f, x, w };
    x += w + GUTTER;
    return slot;
  });
  const allCheckbox = fields.every((f) => f.layout.kind === 'checkbox');
  const maxH = Math.max(...fields.map((f) => f.layout.height));
  const height = allCheckbox ? maxH + 6 : LABEL_H + maxH + ROW_GAP;
  return { placed, height, allCheckbox };
}

function normalizeSerial(raw, { fields, errors }) {
  if (!isPlainObject(raw)) {
    errors.push('serial: must be an object');
    return undefined;
  }
  if (raw.inheritFromParent === true) {
    // Linked/child forms inherit the parent's serial config, but the stamp
    // rect is still required — serialConfigErrors() validates it even when
    // the counter itself lives on the parent form.
    const inherited = { inheritFromParent: true, stamp: { page: 0, rect: SERIAL_STAMP_RECT.slice() } };
    if (isPlainObject(raw.stamp)) {
      if (raw.stamp.page !== undefined) inherited.stamp.page = raw.stamp.page;
      if (Array.isArray(raw.stamp.rect) && raw.stamp.rect.length === 4) inherited.stamp.rect = raw.stamp.rect.slice();
    }
    return inherited;
  }
  const out = { stamp: { page: 0, rect: SERIAL_STAMP_RECT.slice() } };
  if (isPlainObject(raw.stamp)) {
    if (raw.stamp.page !== undefined) out.stamp.page = raw.stamp.page;
    if (Array.isArray(raw.stamp.rect) && raw.stamp.rect.length === 4) out.stamp.rect = raw.stamp.rect.slice();
  }
  for (const key of ['mode', 'lineSource', 'scopeField', 'scopeLabel', 'prefix', 'padding', 'startNumber', 'allowAdHocLines']) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  if (raw.scheme !== undefined) {
    if (raw.scheme !== 'per-tail' && raw.scheme !== 'global') {
      errors.push(`serial: scheme must be "per-tail" or "global" (got "${raw.scheme}")`);
    } else {
      out.scheme = raw.scheme;
    }
  }
  if (out.scopeField !== undefined) {
    if (!fields.some((f) => f.pub.name === out.scopeField)) {
      errors.push(`serial: scopeField "${out.scopeField}" does not name a form field`);
    }
  } else if (out.scheme !== 'per-tail') {
    // serial.js defaults to "per-tail" (which requires a scopeField); standalone
    // starter forms without a scope field must be explicitly global.
    out.scheme = 'global';
  }
  return out;
}

/**
 * Minimal "link" pass-through for linked/child starter forms (e.g. CDC
 * attachments inheriting a tech log's serial). The registry's linkConfigErrors
 * re-validates the full shape at compile time; we only check the pieces that
 * depend on this form's own fields (copyFromParent targets).
 */
function normalizeLink(raw, { fields, errors }) {
  if (!isPlainObject(raw)) {
    errors.push('link: must be an object');
    return undefined;
  }
  const out = {};
  if (typeof raw.parentForm !== 'string' || !ID_RE.test(raw.parentForm)) {
    errors.push(`link: parentForm "${raw.parentForm}" must be a valid form id`);
  } else {
    out.parentForm = raw.parentForm;
  }
  for (const key of ['cardinality', 'serialMode']) {
    if (raw[key] !== undefined) out[key] = String(raw[key]);
  }
  if (raw.autoCreateParent !== undefined) out.autoCreateParent = Boolean(raw.autoCreateParent);
  if (raw.copyFromParent !== undefined) {
    if (!isPlainObject(raw.copyFromParent)) {
      errors.push('link: copyFromParent must be an object mapping parentField -> childField');
    } else {
      const copy = {};
      for (const [parentField, childField] of Object.entries(raw.copyFromParent)) {
        if (typeof childField !== 'string' || !fields.some((f) => f.pub.name === childField)) {
          errors.push(`link: copyFromParent target "${childField}" does not name a form field`);
        } else {
          copy[parentField] = childField;
        }
      }
      out.copyFromParent = copy;
    }
  }
  return out;
}

function normalizeSigning(raw, { fields, errors }) {
  if (!isPlainObject(raw) || typeof raw.field !== 'string') {
    errors.push('signing: must be an object with a "field" name');
    return undefined;
  }
  const field = fields.find((f) => f.pub.name === raw.field);
  if (!field) {
    errors.push(`signing: field "${raw.field}" does not exist`);
    return undefined;
  }
  if (field.pub.widget !== 'signature') {
    errors.push(`signing: field "${raw.field}" must use widget "signature"`);
    return undefined;
  }
  const out = { field: raw.field };
  if (raw.title !== undefined) out.title = String(raw.title);
  if (raw.intent !== undefined) out.intent = String(raw.intent);
  if (raw.requirePin !== undefined) out.requirePin = Boolean(raw.requirePin);
  return out;
}

function normalizeStages(raw, { fields, sectionIds, errors }) {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push('stages: must be a non-empty array');
    return undefined;
  }
  const stages = [];
  const seenIds = new Set();
  const claimedSections = new Map();
  raw.forEach((stage, index) => {
    const where = `stages[${index}]`;
    if (!isPlainObject(stage)) {
      errors.push(`${where}: must be an object`);
      return;
    }
    const id = typeof stage.id === 'string' ? stage.id : '';
    if (!STAGE_ID_RE.test(id)) {
      errors.push(`${where}: id must match ${STAGE_ID_RE}`);
      return;
    }
    if (seenIds.has(id)) {
      errors.push(`${where}: duplicate stage id "${id}"`);
      return;
    }
    seenIds.add(id);
    const out = { id };
    if (stage.title !== undefined) out.title = String(stage.title);
    if (!Array.isArray(stage.sections) || stage.sections.length === 0) {
      errors.push(`${where}: requires a non-empty "sections" array`);
      return;
    }
    const sections = [];
    for (const sectionId of stage.sections) {
      if (!sectionIds.has(sectionId)) {
        errors.push(`${where}: unknown section "${sectionId}"`);
        return;
      }
      if (claimedSections.has(sectionId)) {
        errors.push(`${where}: section "${sectionId}" is already claimed by stage "${claimedSections.get(sectionId)}"`);
        return;
      }
      claimedSections.set(sectionId, id);
      sections.push(sectionId);
    }
    out.sections = sections;
    if (Array.isArray(stage.fields)) {
      out.fields = [];
      for (const fieldName of stage.fields) {
        const field = fields.find((f) => f.pub.name === fieldName);
        if (!field) {
          errors.push(`${where}: unknown field "${fieldName}"`);
          return;
        }
        if (!sections.includes(field.pub.section)) {
          errors.push(`${where}: field "${fieldName}" lives in section "${field.pub.section}" which belongs to another stage`);
          return;
        }
        out.fields.push(fieldName);
      }
    }
    if (typeof stage.signature !== 'string') {
      errors.push(`${where}: requires a "signature" field name`);
      return;
    }
    const sigField = fields.find((f) => f.pub.name === stage.signature);
    if (!sigField) {
      errors.push(`${where}: signature field "${stage.signature}" does not exist`);
      return;
    }
    if (sigField.pub.widget !== 'signature') {
      errors.push(`${where}: signature field "${stage.signature}" must use widget "signature"`);
      return;
    }
    if (!sections.includes(sigField.pub.section)) {
      errors.push(`${where}: signature field "${stage.signature}" must live in one of the stage's sections`);
      return;
    }
    out.signature = stage.signature;
    if (stage.intent !== undefined) out.intent = String(stage.intent);
    if (stage.requirePin !== undefined) out.requirePin = Boolean(stage.requirePin);
    if (Array.isArray(stage.roles)) out.roles = stage.roles.map(String);
    if (stage.allowSameSigner !== undefined) out.allowSameSigner = Boolean(stage.allowSameSigner);
    if (stage.deliver !== undefined) out.deliver = Boolean(stage.deliver);
    if (stage.rolesConfigurable !== undefined) out.rolesConfigurable = Boolean(stage.rolesConfigurable);
    if (isPlainObject(stage.skipIf)) out.skipIf = { field: String(stage.skipIf.field), equals: stage.skipIf.equals };
    stages.push(out);
  });
  if (stages.length === 0) return undefined;
  for (const sectionId of sectionIds) {
    if (!claimedSections.has(sectionId)) {
      errors.push(`stages: section "${sectionId}" is not assigned to any stage`);
    }
  }
  return stages;
}

/**
 * Validate and normalize an authoring spec into a compile-ready model.
 * Throws a single Error listing every problem found (actionable messages).
 */
export function normalizeSpec(spec) {
  const errors = [];
  if (!isPlainObject(spec)) throw new Error('Invalid starter-form spec: expected an object');

  const id = typeof spec.id === 'string' ? spec.id : '';
  if (!ID_RE.test(id)) {
    errors.push(`id "${id}" must match ${ID_RE} (lowercase letters, digits, hyphens)`);
  }
  const title = typeof spec.title === 'string' ? spec.title.trim() : '';
  if (!title) errors.push('title is required');
  let description;
  if (spec.description !== undefined) {
    if (typeof spec.description !== 'string') errors.push('description must be a string');
    else description = spec.description;
  }
  let category;
  if (spec.category !== undefined) {
    if (typeof spec.category !== 'string' || spec.category.length === 0 || spec.category.length > 40) {
      errors.push('category must be a non-empty string of at most 40 characters');
    } else {
      category = spec.category;
    }
  }
  const version = spec.version === undefined ? 1 : spec.version;
  if (!Number.isInteger(version) || version < 1) errors.push('version must be an integer >= 1');
  if (spec.guestSigning !== undefined && typeof spec.guestSigning !== 'boolean') {
    errors.push('guestSigning must be a boolean');
  }
  if (spec.drafts !== undefined && typeof spec.drafts !== 'boolean') errors.push('drafts must be a boolean');
  if (spec.retainPdf !== undefined && typeof spec.retainPdf !== 'boolean') errors.push('retainPdf must be a boolean');

  const hasSigning = spec.signing !== undefined && spec.signing !== null && spec.signing !== false;
  const hasStages = Array.isArray(spec.stages) && spec.stages.length > 0;
  if (hasSigning && hasStages) {
    errors.push('signing and stages are mutually exclusive — use one or the other');
  }
  if (spec.guestSigning === true && hasStages) {
    errors.push('guestSigning is not supported with multi-stage forms (stages)');
  }
  if (spec.drafts === true && hasStages) {
    errors.push('drafts is not supported with multi-stage forms (stages)');
  }

  if (!Array.isArray(spec.sections) || spec.sections.length === 0) {
    errors.push('sections is required and must be a non-empty array');
  }

  const names = new Set();
  const sections = [];
  const fields = [];
  const sectionIds = new Set();

  if (Array.isArray(spec.sections)) {
    spec.sections.forEach((rawSection, index) => {
      const where = `sections[${index}]`;
      if (!isPlainObject(rawSection)) {
        errors.push(`${where}: must be an object`);
        return;
      }
      const sectionTitle = typeof rawSection.title === 'string' ? rawSection.title.trim() : '';
      if (!sectionTitle) {
        errors.push(`${where}: title is required`);
        return;
      }
      const explicitId = rawSection.id !== undefined;
      let sectionId = explicitId ? String(rawSection.id) : slugify(sectionTitle);
      if (!ID_RE.test(sectionId)) {
        errors.push(`${where}: id "${sectionId}" must match ${ID_RE}`);
        return;
      }
      if (explicitId && sectionIds.has(sectionId)) {
        errors.push(`${where}: duplicate section id "${sectionId}"`);
        return;
      }
      // Slugified titles get sequential suffixes (-2, -3, ...) when the id is taken.
      let suffix = 2;
      while (sectionIds.has(sectionId)) {
        sectionId = `${slugify(sectionTitle)}-${suffix}`;
        suffix += 1;
      }
      sectionIds.add(sectionId);

      const section = { id: sectionId, title: sectionTitle, items: [] };
      const sectionFields = [];

      // Static text: notice + paragraphs.
      const textParas = [];
      if (rawSection.notice !== undefined) {
        if (typeof rawSection.notice !== 'string') errors.push(`${where}: notice must be a string`);
        else textParas.push(rawSection.notice);
      }
      if (rawSection.paragraphs !== undefined) {
        if (!Array.isArray(rawSection.paragraphs) || rawSection.paragraphs.some((p) => typeof p !== 'string')) {
          errors.push(`${where}: paragraphs must be an array of strings`);
        } else {
          textParas.push(...rawSection.paragraphs);
        }
      }
      if (textParas.length > 0) {
        section.items.push({ kind: 'text', paragraphs: textParas });
      }

      // Field rows.
      if (rawSection.rows !== undefined) {
        if (!Array.isArray(rawSection.rows) || rawSection.rows.length === 0) {
          errors.push(`${where}: rows must be a non-empty array of field arrays`);
        } else {
          rawSection.rows.forEach((row, rowIndex) => {
            if (!Array.isArray(row) || row.length === 0) {
              errors.push(`${where}.rows[${rowIndex}]: must be a non-empty array`);
              return;
            }
            const normalized = row
              .map((rawField) => normalizeFieldSpec(rawField, {
                where: `${where}.rows[${rowIndex}]`,
                sectionId,
                names,
                errors,
              }))
              .filter(Boolean);
            if (normalized.length > 0) {
              section.items.push({ kind: 'rows', row: planRowShape(normalized) });
              sectionFields.push(...normalized);
            }
          });
        }
      }

      // Checkbox group block.
      if (rawSection.checkboxes !== undefined) {
        const block = rawSection.checkboxes;
        if (!isPlainObject(block) || !Array.isArray(block.items) || block.items.length === 0) {
          errors.push(`${where}: checkboxes requires { columns?, items: [{ name, label }] }`);
        } else {
          const columns = block.columns === undefined ? 1 : block.columns;
          if (!Number.isInteger(columns) || columns < 1 || columns > 4) {
            errors.push(`${where}: checkboxes.columns must be an integer 1..4`);
          } else {
            const items = [];
            block.items.forEach((item, itemIndex) => {
              const normalized = normalizeFieldSpec(
                { ...item, widget: item.widget === undefined ? 'checkbox' : item.widget },
                { where: `${where}.checkboxes.items[${itemIndex}]`, sectionId, names, errors },
              );
              if (normalized) items.push(normalized);
            });
            if (items.length > 0) {
              section.items.push({ kind: 'checkboxes', columns, items });
              sectionFields.push(...items);
            }
          }
        }
      }

      // Table (+ optional summary row below it).
      if (rawSection.table !== undefined) {
        const table = normalizeTable(rawSection.table, { where: `${where}.table`, sectionId, names, errors });
        if (table) {
          section.items.push({ kind: 'table', table });
          sectionFields.push(...table.fields, ...table.summaryFields);
        }
      }

      sections.push({ id: sectionId, title: sectionTitle, items: section.items, fields: sectionFields });
      fields.push(...sectionFields);
    });
  }

  const serial = spec.serial === undefined ? undefined : normalizeSerial(spec.serial, { fields, errors });
  const link = spec.link === undefined ? undefined : normalizeLink(spec.link, { fields, errors });
  let signing;
  if (hasSigning) signing = normalizeSigning(spec.signing, { fields, errors });
  let stages;
  if (hasStages) stages = normalizeStages(spec.stages, { fields, sectionIds, errors });
  // A form with sections but no signature at all is allowed, but starter specs
  // should sign; warn-free: just proceed.

  let email;
  if (spec.email !== undefined) {
    if (!isPlainObject(spec.email)) errors.push('email must be an object');
    else {
      email = {};
      for (const key of ['subject', 'body', 'filename']) {
        if (spec.email[key] !== undefined) {
          if (typeof spec.email[key] !== 'string') errors.push(`email.${key} must be a string`);
          else email[key] = spec.email[key];
        }
      }
    }
  }
  if (email === undefined) {
    // Sensible defaults for generic handler email delivery.
    email = {
      subject: title || id,
      body: `Attached: ${title || id}`,
      filename: `${id || 'form'}.pdf`,
    };
  }

  if (errors.length > 0) {
    throw new Error(`Invalid starter-form spec${id ? ` "${id}"` : ''}:\n  - ${errors.join('\n  - ')}`);
  }

  return {
    id,
    title,
    description,
    category,
    version,
    guestSigning: spec.guestSigning === true,
    drafts: spec.drafts === true,
    retainPdf: spec.retainPdf !== false,
    email,
    signing,
    stages,
    serial,
    link,
    sections,
    fields,
  };
}

function setRightAlign(tf) {
  tf.setAlignment(TextAlignment.Right);
}

const PAGE_CAPACITY = PAGE_HEIGHT - PAGE_MARGIN - CONT_BAR_H - 14 - CONTENT_BOTTOM;

/**
 * Lay the compiled model out onto deterministic US Letter pages.
 * Returns { def, pdfBytes }.
 */
async function renderPdf(model) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setCreationDate(FIXED_TIMESTAMP);
  doc.setModificationDate(FIXED_TIMESTAMP);
  doc.setTitle(model.title);
  doc.setProducer('Ready 4 Forms');
  doc.setCreator(`ready-for-forms-starter-compiler ${model.id} v${model.version}`);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const S = makeSanitizer(font);
  const pdfForm = doc.getForm();
  const fieldByName = new Map(model.fields.map((f) => [f.pub.name, f]));

  const state = { page: null, y: 0, pageIndex: 0 };

  function addPage(continuation) {
    const page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    state.page = page;
    state.pageIndex += 1;
    if (!continuation) {
      page.drawRectangle({ x: PAGE_MARGIN, y: BANNER_Y, width: CONTENT_W, height: BANNER_H, color: NAVY });
      const hasSerial = Boolean(model.serial);
      if (hasSerial) {
        // Reserved white box for the serial stamp (top-right of the banner).
        page.drawRectangle({ x: 446, y: 726, width: 132, height: 26, color: WHITE });
      }
      const maxTextW = hasSerial ? 446 - (PAGE_MARGIN + 14) - 8 : CONTENT_W - 28;
      page.drawText(truncateToWidth(bold, S(model.title), 15, maxTextW), {
        x: PAGE_MARGIN + 14,
        y: BANNER_Y + 34,
        size: 15,
        font: bold,
        color: WHITE,
      });
      if (model.description) {
        page.drawText(truncateToWidth(font, S(model.description), 8.5, maxTextW), {
          x: PAGE_MARGIN + 14,
          y: BANNER_Y + 18,
          size: 8.5,
          font,
          color: SUBTITLE,
        });
      }
      state.y = BANNER_Y - 12;
    } else {
      const barY = PAGE_HEIGHT - PAGE_MARGIN - CONT_BAR_H;
      page.drawRectangle({ x: PAGE_MARGIN, y: barY, width: CONTENT_W, height: CONT_BAR_H, color: NAVY });
      page.drawText(truncateToWidth(bold, S(model.title), 8, CONTENT_W - 16), {
        x: PAGE_MARGIN + 8,
        y: barY + 7,
        size: 8,
        font: bold,
        color: WHITE,
      });
      state.y = barY - 14;
    }
  }

  function ensure(h) {
    if (state.y - h < CONTENT_BOTTOM) {
      addPage(true);
      return true;
    }
    return false;
  }

  function drawSectionHeader(title, firstBlockH) {
    // Never orphan a header: only start one when the header plus a whole first
    // block (up to a full page of content) still fits on this page.
    const headerBudget = PAGE_CAPACITY - (SECTION_TOP_GAP + SECTION_HEADER_H + SECTION_AFTER_HEADER);
    ensure(SECTION_TOP_GAP + SECTION_HEADER_H + SECTION_AFTER_HEADER + Math.min(firstBlockH, headerBudget));
    state.y -= SECTION_TOP_GAP;
    const barY = state.y - SECTION_HEADER_H;
    state.page.drawRectangle({
      x: PAGE_MARGIN,
      y: barY,
      width: CONTENT_W,
      height: SECTION_HEADER_H,
      color: LIGHT_BG,
      borderColor: BORDER,
      borderWidth: 0.75,
    });
    state.page.drawText(truncateToWidth(bold, S(title), 9, CONTENT_W - 16), {
      x: PAGE_MARGIN + 8,
      y: barY + 5,
      size: 9,
      font: bold,
      color: NAVY,
    });
    state.y = barY - SECTION_AFTER_HEADER;
  }

  function textBlockHeight(paragraphs) {
    let lines = 0;
    for (const para of paragraphs) lines += wrapText(font, S(para), 8.5, CONTENT_W - 8).length;
    return lines * LINE_H + (paragraphs.length - 1) * PARA_GAP + 4;
  }

  function drawTextBlock(item) {
    ensure(item.height);
    let y = state.y - 10;
    for (const para of item.paragraphs) {
      for (const line of wrapText(font, S(para), 8.5, CONTENT_W - 8)) {
        state.page.drawText(line, { x: PAGE_MARGIN + 4, y, size: 8.5, font, color: TEXT });
        y -= LINE_H;
      }
      y -= PARA_GAP;
    }
    state.y -= item.height;
  }

  function drawField(entry, x, topY, w, skipLabel) {
    const { pub, layout } = entry;
    const page = state.page;
    if (layout.kind === 'checkbox') {
      // In a mixed row the box aligns with the adjacent input boxes; a row of
      // only checkboxes has no label above it, so keep it near the top.
      const boxY = skipLabel ? topY - 12 : topY - 28;
      page.drawRectangle({ x, y: boxY, width: 11, height: 11, color: WHITE, borderColor: BORDER, borderWidth: 0.75 });
      const cb = pdfForm.createCheckBox(pub.name);
      cb.addToPage(page, { x, y: boxY, width: 11, height: 11, borderWidth: 0 });
      const lines = wrapText(font, S(pub.label), 8.5, Math.max(w - 16, 20)).slice(0, 2);
      lines.forEach((line, i) => {
        page.drawText(line, { x: x + 16, y: boxY + 2.5 - i * 10, size: 8.5, font, color: TEXT });
      });
      return;
    }
    if (!skipLabel) {
      page.drawText(truncateToWidth(bold, S(pub.label), 7.5, w), {
        x,
        y: topY - 8,
        size: 7.5,
        font: bold,
        color: MUTED,
      });
    }
    if (layout.kind === 'radio') {
      drawRadio(entry, x, topY, w);
      return;
    }
    const h = layout.height;
    const fieldY = topY - 13 - h;
    page.drawRectangle({
      x,
      y: fieldY,
      width: w,
      height: h,
      color: layout.calculated ? LIGHT_BG : WHITE,
      borderColor: BORDER,
      borderWidth: 0.75,
    });
    const tf = pdfForm.createTextField(pub.name);
    if (layout.kind === 'multiline') tf.enableMultiline();
    tf.addToPage(page, { x: x + 2, y: fieldY + 1.5, width: w - 4, height: h - 3, borderWidth: 0 });
    tf.setFontSize(layout.kind === 'multiline' ? 9 : 10);
    if (layout.rightAlign) setRightAlign(tf);
  }

  /** Wrap radio options onto horizontal lines that fit within width w. */
  function planRadioLines(options, w) {
    const lines = [[]];
    let cursor = 0;
    for (const option of options) {
      const label = S(option.label);
      const labelW = Math.min(font.widthOfTextAtSize(label, 8), Math.max(w - 27, 20));
      const itemW = 15 + labelW + 12;
      if (cursor > 0 && cursor + itemW > w) {
        lines.push([]);
        cursor = 0;
      }
      lines[lines.length - 1].push({ option, x: cursor, labelW });
      cursor += itemW;
    }
    return lines;
  }

  function drawRadio(entry, x, topY, w) {
    const page = state.page;
    const rg = pdfForm.createRadioGroup(entry.pub.name);
    // prepareSection pre-plans wrapped lines (and grows the row to fit them);
    // the inline plan is a fallback for radio fields outside rows.
    const lines = entry.layout.radioLines || planRadioLines(entry.pub.options || [], w);
    lines.forEach((line, li) => {
      const boxY = topY - 24 - li * RADIO_LINE_H;
      for (const placed of line) {
        const optX = x + placed.x;
        page.drawRectangle({ x: optX, y: boxY, width: 11, height: 11, color: WHITE, borderColor: BORDER, borderWidth: 0.75 });
        rg.addOptionToPage(placed.option.acroValue, page, { x: optX, y: boxY, width: 11, height: 11, borderWidth: 0 });
        if (placed.labelW > 8) {
          page.drawText(truncateToWidth(font, S(placed.option.label), 8, placed.labelW), {
            x: optX + 15,
            y: boxY + 2.5,
            size: 8,
            font,
            color: TEXT,
          });
        }
      }
    });
  }

  function drawRowItem(rowItem) {
    ensure(rowItem.height);
    const topY = state.y;
    for (const slot of rowItem.placed) {
      drawField(slot.field, slot.x, topY, slot.w, rowItem.allCheckbox);
    }
    state.y -= rowItem.height;
  }

  function planCheckboxRows(columns, items) {
    const colW = (CONTENT_W - GUTTER * (columns - 1)) / columns;
    const rows = [];
    for (let i = 0; i < items.length; i += columns) {
      const placed = items.slice(i, i + columns).map((entry, j) => {
        const x = PAGE_MARGIN + j * (colW + GUTTER);
        const lines = wrapText(font, S(entry.pub.label), 8.5, colW - 16);
        const capped = lines.length > 2
          ? [lines[0], truncateToWidth(font, lines.slice(1).join(' '), 8.5, colW - 16)]
          : lines;
        return { entry, x, w: colW, lines: capped };
      });
      const maxLines = Math.max(...placed.map((p) => p.lines.length));
      rows.push({ placed, height: maxLines * 10 + 8 });
    }
    return rows;
  }

  function drawCheckboxRow(rowItem) {
    ensure(rowItem.height);
    const topY = state.y;
    for (const slot of rowItem.placed) {
      const boxY = topY - 12;
      state.page.drawRectangle({ x: slot.x, y: boxY, width: 11, height: 11, color: WHITE, borderColor: BORDER, borderWidth: 0.75 });
      const cb = pdfForm.createCheckBox(slot.entry.pub.name);
      cb.addToPage(state.page, { x: slot.x, y: boxY, width: 11, height: 11, borderWidth: 0 });
      slot.lines.forEach((line, i) => {
        state.page.drawText(line, { x: slot.x + 16, y: boxY + 2.5 - i * 10, size: 8.5, font, color: TEXT });
      });
    }
    state.y -= rowItem.height;
  }

  function drawTableBlock(table) {
    const { columns, rowCount } = table;
    const flexTotal = columns.reduce((sum, c) => sum + c.flex, 0);
    const colWidths = columns.map((c) => ((CONTENT_W - TABLE_NUM_W) * c.flex) / flexTotal);
    const colX = [];
    let cx = PAGE_MARGIN + TABLE_NUM_W;
    for (const w of colWidths) {
      colX.push(cx);
      cx += w;
    }

    const drawHeader = () => {
      const headerY = state.y - TABLE_HEADER_H;
      const page = state.page;
      page.drawRectangle({
        x: PAGE_MARGIN,
        y: headerY,
        width: CONTENT_W,
        height: TABLE_HEADER_H,
        color: LIGHT_BG,
        borderColor: BORDER,
        borderWidth: 0.75,
      });
      page.drawText('#', {
        x: PAGE_MARGIN + (TABLE_NUM_W - font.widthOfTextAtSize('#', 8)) / 2,
        y: headerY + 5,
        size: 8,
        font: bold,
        color: NAVY,
      });
      columns.forEach((col, i) => {
        page.drawLine({
          start: { x: colX[i], y: headerY },
          end: { x: colX[i], y: headerY + TABLE_HEADER_H },
          color: BORDER,
          thickness: 0.75,
        });
        page.drawText(truncateToWidth(bold, S(col.label), 8, colWidths[i] - 8), {
          x: colX[i] + 4,
          y: headerY + 5,
          size: 8,
          font: bold,
          color: NAVY,
        });
      });
      state.y = headerY - 2;
    };

    const drawRow = (rowNum) => {
      const rowY = state.y - TABLE_ROW_H;
      const page = state.page;
      page.drawRectangle({
        x: PAGE_MARGIN,
        y: rowY,
        width: CONTENT_W,
        height: TABLE_ROW_H,
        color: WHITE,
        borderColor: BORDER,
        borderWidth: 0.75,
      });
      page.drawText(String(rowNum), {
        x: PAGE_MARGIN + (TABLE_NUM_W - font.widthOfTextAtSize(String(rowNum), 8)) / 2,
        y: rowY + 6,
        size: 8,
        font,
        color: MUTED,
      });
      columns.forEach((col, i) => {
        page.drawLine({
          start: { x: colX[i], y: rowY },
          end: { x: colX[i], y: rowY + TABLE_ROW_H },
          color: BORDER,
          thickness: 0.75,
        });
        const fieldName = `${table.prefix}${rowNum}_${col.key}`;
        const entry = fieldByName.get(fieldName);
        if (!entry) return;
        const cellX = colX[i];
        const cellW = colWidths[i];
        page.drawRectangle({
          x: cellX + 2,
          y: rowY + 2,
          width: cellW - 4,
          height: TABLE_ROW_H - 4,
          color: col.calculated ? LIGHT_BG : WHITE,
          borderColor: BORDER,
          borderWidth: 0.5,
        });
        const tf = pdfForm.createTextField(fieldName);
        tf.addToPage(page, { x: cellX + 3, y: rowY + 3, width: cellW - 6, height: TABLE_ROW_H - 6, borderWidth: 0 });
        tf.setFontSize(9);
        if (col.widget === 'number' || col.calculated) setRightAlign(tf);
      });
      state.y = rowY - 2;
    };

    ensure(TABLE_HEADER_H + TABLE_ROW_H + 4);
    drawHeader();
    for (let rowNum = 1; rowNum <= rowCount; rowNum += 1) {
      if (ensure(TABLE_ROW_H + 4)) drawHeader();
      drawRow(rowNum);
    }
    if (table.summary) {
      for (const rowItem of table.summary.rows) {
        ensure(rowItem.height + 8);
        state.y -= 8;
        drawRowItem(rowItem);
      }
    }
  }

  function prepareSection(section) {
    const items = [];
    for (const item of section.items) {
      if (item.kind === 'text') {
        const height = textBlockHeight(item.paragraphs);
        if (height > PAGE_CAPACITY) {
          throw new Error(`Section "${section.title}": static text block is too long for a single page`);
        }
        items.push({ ...item, height });
      } else if (item.kind === 'checkboxes') {
        items.push({ kind: 'checkboxes', rows: planCheckboxRows(item.columns, item.items) });
      } else if (item.kind === 'rows') {
        // Plan radio option wrapping now (the font is embedded) so every
        // option gets a readable line and the row grows tall enough to fit it.
        const row = item.row;
        for (const slot of row.placed) {
          if (slot.field.layout.kind !== 'radio') continue;
          const lines = planRadioLines(slot.field.pub.options || [], slot.w);
          slot.field.layout.radioLines = lines;
          const needed = LABEL_H + lines.length * RADIO_LINE_H + ROW_GAP;
          if (needed > row.height) row.height = needed;
        }
        items.push(item);
      } else {
        items.push(item);
      }
    }
    return items;
  }

  addPage(false);
  for (const section of model.sections) {
    const items = prepareSection(section);
    let firstH = 20;
    if (items.length > 0) {
      const first = items[0];
      if (first.kind === 'table') firstH = TABLE_HEADER_H + TABLE_ROW_H + 4;
      else if (first.kind === 'rows') firstH = first.row.height;
      else if (first.kind === 'checkboxes') firstH = first.rows[0].height;
      else firstH = first.height;
    }
    drawSectionHeader(section.title, firstH);
    for (const item of items) {
      if (item.kind === 'text') drawTextBlock(item);
      else if (item.kind === 'rows') drawRowItem(item.row);
      else if (item.kind === 'checkboxes') {
        for (const rowItem of item.rows) drawCheckboxRow(rowItem);
      } else if (item.kind === 'table') drawTableBlock(item.table);
    }
  }

  // Subtle footer on every page: form title (+ page numbers when multi-page).
  const pages = doc.getPages();
  pages.forEach((page, index) => {
    page.drawLine({
      start: { x: PAGE_MARGIN, y: 34 },
      end: { x: PAGE_MARGIN + CONTENT_W, y: 34 },
      color: BORDER,
      thickness: 0.5,
    });
    page.drawText(truncateToWidth(font, S(model.title), 7.5, CONTENT_W - 120), {
      x: PAGE_MARGIN,
      y: FOOTER_Y,
      size: 7.5,
      font,
      color: MUTED,
    });
    if (pages.length > 1) {
      const label = `Page ${index + 1} of ${pages.length}`;
      page.drawText(label, {
        x: PAGE_MARGIN + CONTENT_W - font.widthOfTextAtSize(label, 7.5),
        y: FOOTER_Y,
        size: 7.5,
        font,
        color: MUTED,
      });
    }
  });

  const def = {
    id: model.id,
    title: model.title,
    ...(model.description && { description: model.description }),
    ...(model.category && { category: model.category }),
    version: model.version,
    template: 'template.pdf',
    flatten: true,
    retainPdf: model.retainPdf,
    ...(model.email && { email: model.email }),
    ...(model.guestSigning && { guestSigning: true }),
    ...(model.drafts && { drafts: true }),
    ...(model.signing && { signing: model.signing }),
    ...(model.stages && { stages: model.stages }),
    ...(model.serial && { serial: model.serial }),
    ...(model.link && { link: model.link }),
    sections: model.sections.map((s) => ({ id: s.id, title: s.title })),
    fields: model.fields.map((f) => f.pub),
  };

  const pdfBytes = Buffer.from(await doc.save());
  return { def, pdfBytes };
}

/**
 * Compile an authoring spec into verified form assets.
 *
 * @param {object} spec authoring spec (see forms/starter-specs/*.mjs shape)
 * @returns {Promise<{ def: object, pdfBytes: Buffer, templateSha256: string }>}
 *   `def` passes validateFormDefinition(def, { dirName: def.id }) and the
 *   rendered template passes verifyTemplate(compileForm(def, ...)). Bytes are
 *   deterministic: the same spec always yields identical PDFs and SHA-256.
 */
export async function compileStarterForm(spec) {
  const model = normalizeSpec(spec);
  const { def, pdfBytes } = await renderPdf(model);
  const templateSha256 = createHash('sha256').update(pdfBytes).digest('hex');
  const fullDef = { ...def, templateSha256 };
  validateFormDefinition(fullDef, { dirName: fullDef.id });
  await verifyTemplate(compileForm(fullDef, { templateBytes: pdfBytes }));
  return { def: fullDef, pdfBytes, templateSha256 };
}
