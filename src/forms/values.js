const PNG_DATA_URL_RE = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/;
const MAX_TEXT_LENGTH = 2000;

/** AcroForm field name(s) a definition field writes to; one value may fill several template fields. */
export const acroNamesOf = (field) => [].concat(field.acroName || field.name);

export function decodePngDataUrl(value) {
  const m = PNG_DATA_URL_RE.exec(value || '');
  return m ? Buffer.from(m[1], 'base64') : null;
}

/**
 * Normalize submitted values against a form definition: rejects unknown names,
 * enforces required fields, and coerces each widget's value to its canonical
 * shape (strings, booleans, PNG data URLs). Empty values are dropped.
 */
export function normalizeValues(def, raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest('values must be an object keyed by field name');
  }
  const byName = new Map(def.fields.map((f) => [f.name, f]));
  const errors = [];
  const out = {};

  for (const name of Object.keys(raw)) {
    if (!byName.has(name)) errors.push(`unknown field "${name}"`);
  }

  for (const field of def.fields) {
    let v = raw[field.name];
    if (field.type === 'calculated') {
      if (v !== undefined) errors.push(`${field.name} is calculated and cannot be entered`);
      continue;
    }
    if (field.widget === 'checkbox') {
      if (v === undefined || v === null || v === '') v = false;
      if (typeof v === 'string') v = ['true', 'on', '1', 'yes', 'x'].includes(v.toLowerCase());
      if (typeof v !== 'boolean') {
        errors.push(`${field.name} must be a boolean`);
        continue;
      }
      if (field.required && !v) errors.push(`${field.name} is required`);
      if (v) out[field.name] = true;
      continue;
    }
    if (v === undefined || v === null) v = '';
    if (typeof v === 'number') v = String(v);
    if (typeof v !== 'string') {
      errors.push(`${field.name} must be a string`);
      continue;
    }
    v = field.widget === 'multiline' ? v.replace(/\r\n?/g, '\n') : v.trim();
    if (field.widget === 'signature' && v && !decodePngDataUrl(v)) {
      errors.push(`${field.name} must be a PNG data URL`);
      continue;
    }
    if (field.widget !== 'signature' && v.length > MAX_TEXT_LENGTH) {
      errors.push(`${field.name} is too long`);
      continue;
    }
    if (!v.trim()) {
      if (field.required) errors.push(`${field.name} is required`);
      continue;
    }
    if ((field.widget === 'radio' || field.widget === 'select') && !optionValues(field).includes(v)) {
      errors.push(`${field.name} must be one of ${optionValues(field).filter(Boolean).join(', ')}`);
      continue;
    }
    out[field.name] = v;
  }

  if (errors.length) {
    const err = badRequest(`Invalid values: ${errors.join('; ')}`);
    err.errors = errors;
    throw err;
  }
  return out;
}

/** Replace {fieldName} and {today} placeholders; unknown placeholders become empty. */
export function interpolate(template, values, { today = new Date() } = {}) {
  const iso = today.toISOString().slice(0, 10);
  return String(template || '').replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
    if (key === 'today') return iso;
    const v = values[key];
    return typeof v === 'string' ? v : '';
  });
}

export function safeFilename(name) {
  const cleaned = String(name)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-(?=\.pdf$)|-$/g, '');
  return cleaned.toLowerCase().endsWith('.pdf') ? cleaned : `${cleaned || 'form'}.pdf`;
}

const optionValues = (field) => field.options.map((o) => (typeof o === 'object' ? o.value : o));

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}
