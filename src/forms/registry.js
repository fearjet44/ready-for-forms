import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument, PDFTextField, PDFCheckBox, PDFRadioGroup, PDFSignature } from 'pdf-lib';
import { handlerFor } from './handlers.js';
import { acroNamesOf } from './values.js';

export const FIELD_TYPES = new Set(['input', 'calculated']);
export const WIDGETS = new Set(['text', 'multiline', 'date', 'checkbox', 'signature', 'choice', 'radio', 'select']);
// acroform: written into a named template field; overlay: drawn at rect; data: captured but not drawn on the template.
export const SOURCES = new Set(['acroform', 'overlay', 'data']);
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/** pdf-lib field class each widget must map to when source is "acroform". */
const ACRO_TYPES = {
  text: [PDFTextField],
  multiline: [PDFTextField],
  date: [PDFTextField],
  select: [PDFTextField],
  checkbox: [PDFCheckBox],
  radio: [PDFRadioGroup],
  signature: [PDFSignature, PDFTextField],
};

/**
 * Validate a form definition (forms/<id>/form.json). Throws with every problem
 * found so a broken definition fails loudly at boot instead of at fill time.
 */
export function validateFormDefinition(def, { dirName } = {}) {
  const errors = [];
  if (!def || typeof def !== 'object') throw new Error('Form definition must be an object');
  if (!ID_RE.test(def.id || '')) errors.push(`invalid id "${def.id}"`);
  if (dirName && def.id !== dirName) errors.push(`id "${def.id}" must match directory "${dirName}"`);
  if (!def.title) errors.push('title is required');
  if (!def.template) errors.push('template is required');
  if (def.templateSha256 && !/^[0-9a-f]{64}$/.test(def.templateSha256)) errors.push('templateSha256 must be a hex SHA-256');
  if (!Array.isArray(def.fields)) errors.push('fields must be an array');
  try {
    handlerFor(def);
  } catch (err) {
    errors.push(err.message);
  }

  const names = new Set();
  for (const [i, f] of (def.fields || []).entries()) {
    const where = `fields[${i}] (${f.name})`;
    if (!f.name || typeof f.name !== 'string') errors.push(`${where}: name is required`);
    if (names.has(f.name)) errors.push(`${where}: duplicate name`);
    names.add(f.name);
    if (!FIELD_TYPES.has(f.type)) errors.push(`${where}: type must be one of ${[...FIELD_TYPES].join(', ')}`);
    if (!WIDGETS.has(f.widget)) errors.push(`${where}: widget must be one of ${[...WIDGETS].join(', ')}`);
    if (!SOURCES.has(f.source)) errors.push(`${where}: source must be one of ${[...SOURCES].join(', ')}`);
    if (f.source === 'overlay' && (!Array.isArray(f.rect) || f.rect.length !== 4 || f.rect.some((n) => typeof n !== 'number'))) {
      errors.push(`${where}: overlay fields need rect [x, y, width, height]`);
    }
    if (['choice', 'radio', 'select'].includes(f.widget) && (!Array.isArray(f.options) || !f.options.length)) {
      errors.push(`${where}: ${f.widget} fields need options`);
    }
    if (f.widget === 'radio' && f.source === 'acroform' && (f.options || []).some((o) => !o.acroValue)) {
      errors.push(`${where}: acroform radio options need acroValue`);
    }
  }
  if (errors.length) {
    const err = new Error(`Invalid form definition${dirName ? ` in ${dirName}` : ''}:\n  - ${errors.join('\n  - ')}`);
    err.errors = errors;
    throw err;
  }
  return def;
}

function loadForm(formsDir, dirName) {
  const dir = path.join(formsDir, dirName);
  const def = JSON.parse(readFileSync(path.join(dir, 'form.json'), 'utf8'));
  validateFormDefinition(def, { dirName });
  const templatePath = path.join(dir, def.template);
  if (!existsSync(templatePath)) throw new Error(`Template not found for ${def.id}: ${templatePath}`);
  const templateBytes = readFileSync(templatePath);
  const templateSha256 = createHash('sha256').update(templateBytes).digest('hex');
  if (def.templateSha256 && def.templateSha256 !== templateSha256) {
    throw new Error(`Template for ${def.id} does not match pinned templateSha256 (got ${templateSha256})`);
  }
  return {
    def,
    dir,
    templatePath,
    templateBytes,
    templateSha256,
    handler: handlerFor(def),
    fieldsByName: new Map(def.fields.map((f) => [f.name, f])),
  };
}

/**
 * Check that every acroform field maps to an existing AcroForm field of a compatible type,
 * and that radio option acroValues exist in the template's radio group.
 */
export async function verifyTemplate(form) {
  const acroFields = form.def.fields.filter((f) => f.source === 'acroform');
  if (!acroFields.length) return;
  const pdfForm = (await PDFDocument.load(form.templateBytes)).getForm();
  const errors = [];
  for (const f of acroFields) {
    for (const name of acroNamesOf(f)) {
      const target = pdfForm.getFieldMaybe(name);
      if (!target) {
        errors.push(`${f.name}: AcroForm field "${name}" not found`);
        continue;
      }
      if (!ACRO_TYPES[f.widget]?.some((T) => target instanceof T)) {
        errors.push(`${f.name}: "${name}" is a ${target.constructor.name}, not usable as ${f.widget}`);
        continue;
      }
      if (f.widget === 'radio') {
        const opts = target.getOptions();
        for (const o of f.options) if (!opts.includes(o.acroValue)) errors.push(`${f.name}: radio option "${o.acroValue}" not in ${name}`);
      }
    }
  }
  if (errors.length) throw new Error(`Template field mapping for ${form.def.id} is wrong:\n  - ${errors.join('\n  - ')}`);
}

export function loadRegistry(formsDir) {
  const forms = new Map();
  for (const entry of readdirSync(formsDir).sort()) {
    const dir = path.join(formsDir, entry);
    if (!statSync(dir).isDirectory() || !existsSync(path.join(dir, 'form.json'))) continue;
    const form = loadForm(formsDir, entry);
    forms.set(form.def.id, form);
  }

  return {
    has: (id) => forms.has(id),
    get(id) {
      const form = forms.get(id);
      if (!form) {
        const err = new Error(`Unknown form "${id}"`);
        err.status = 404;
        throw err;
      }
      return form;
    },
    ids: () => [...forms.keys()],
    verifyTemplates: async () => {
      for (const form of forms.values()) await verifyTemplate(form);
    },
    list: () =>
      [...forms.values()].map(({ def, templateSha256 }) => ({
        id: def.id,
        title: def.title,
        description: def.description || '',
        version: def.version || 1,
        fieldCount: def.fields.length,
        templateSha256,
        ui: def.ui || `/fill.html?form=${encodeURIComponent(def.id)}`,
      })),
  };
}
