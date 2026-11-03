import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';

export const FIELD_TYPES = new Set(['input', 'calculated']);
export const WIDGETS = new Set(['text', 'multiline', 'date', 'checkbox', 'signature', 'choice']);
export const SOURCES = new Set(['acroform', 'overlay']);
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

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
  if (!Array.isArray(def.fields)) errors.push('fields must be an array');

  const names = new Set();
  for (const [i, f] of (def.fields || []).entries()) {
    const where = `fields[${i}] (${f.name})`;
    if (!f.name || typeof f.name !== 'string') errors.push(`${where}: name is required`);
    if (names.has(f.name)) errors.push(`${where}: duplicate name`);
    names.add(f.name);
    if (!FIELD_TYPES.has(f.type)) errors.push(`${where}: type must be one of ${[...FIELD_TYPES].join(', ')}`);
    if (!WIDGETS.has(f.widget)) errors.push(`${where}: widget must be one of ${[...WIDGETS].join(', ')}`);
    if (!SOURCES.has(f.source)) errors.push(`${where}: source must be one of ${[...SOURCES].join(', ')}`);
    if (f.source === 'overlay') {
      if (!Array.isArray(f.rect) || f.rect.length !== 4 || f.rect.some((n) => typeof n !== 'number')) {
        errors.push(`${where}: overlay fields need rect [x, y, width, height]`);
      }
    }
    if (f.widget === 'choice' && (!Array.isArray(f.options) || !f.options.length)) {
      errors.push(`${where}: choice fields need options`);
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
  return {
    def,
    dir,
    templatePath,
    templateBytes,
    templateSha256: createHash('sha256').update(templateBytes).digest('hex'),
    fieldsByName: new Map(def.fields.map((f) => [f.name, f])),
  };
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
    list: () =>
      [...forms.values()].map(({ def, templateSha256 }) => ({
        id: def.id,
        title: def.title,
        description: def.description || '',
        version: def.version || 1,
        fieldCount: def.fields.length,
        templateSha256,
      })),
  };
}
