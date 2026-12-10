export const GLOBAL_SCOPE = 'global';
export const DEFAULT_LINE_KEY = 'default';
const TAIL_RE = /^[A-Z0-9-]{1,10}$/;
export const LINE_KEY_RE = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;
export const FORM_ID_SCOPE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PREFIX_RE = /^[A-Za-z0-9_./ -]{0,16}$/;

/**
 * Document serial scopes with their seed settings. They share the allocator with the aircraft
 * scopes but never a counter: a tail can't be one of these names (see serialDataErrors).
 */
export const DOCUMENT_SCOPES = Object.freeze({
  DA: Object.freeze({ prefix: 'DA-', padding: 4, startNumber: 1 }),
});
export const isDocumentScope = (scope) => Object.hasOwn(DOCUMENT_SCOPES, String(scope ?? '').trim().toUpperCase());

export class StorageError extends Error {
  constructor(message, { code, status = 400 } = {}) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.status = status;
  }
}

/** Normalize a per-form serial line key ('default' or 1-32 uppercase alphanumeric / - / _). */
export function normalizeLineKey(key) {
  const raw = String(key ?? '').trim();
  if (!raw) {
    throw new StorageError('Serial line key is required', { code: 'invalid_line_key' });
  }
  const lower = raw.toLowerCase();
  if (lower === DEFAULT_LINE_KEY || lower === GLOBAL_SCOPE) return DEFAULT_LINE_KEY;
  const upper = raw.toUpperCase();
  if (!LINE_KEY_RE.test(upper)) {
    throw new StorageError(`Invalid serial line key "${key}" (use 1-32 letters, digits, hyphens, or underscores)`, {
      code: 'invalid_line_key',
    });
  }
  return upper;
}

/** Build a composite serial_scopes primary key (<formId>:<lineKey>) for per-form serial isolation. */
export function makeFormScopeKey(formId, lineKey) {
  const cleanFormId = String(formId ?? '').trim().toLowerCase();
  if (!FORM_ID_SCOPE_RE.test(cleanFormId)) {
    throw new StorageError(`Invalid form ID "${formId}" for serial scope`, { code: 'invalid_scope' });
  }
  return `${cleanFormId}:${normalizeLineKey(lineKey)}`;
}

/** Parse a composite <formId>:<lineKey> scope string, or return null for legacy bare scopes. */
export function parseFormScopeKey(scope) {
  const raw = String(scope ?? '').trim();
  const idx = raw.indexOf(':');
  if (idx <= 0) return null;
  const formId = raw.slice(0, idx).trim().toLowerCase();
  const lineRaw = raw.slice(idx + 1).trim();
  if (!FORM_ID_SCOPE_RE.test(formId)) return null;
  try {
    return { formId, lineKey: normalizeLineKey(lineRaw) };
  } catch {
    return null;
  }
}

/** Serial scope is 'global', a legacy bare scope (e.g. 'DA' or tail), or '<formId>:<lineKey>'. */
export function normalizeScope(scope) {
  const raw = String(scope ?? '').trim();
  if (raw.toLowerCase() === GLOBAL_SCOPE) return GLOBAL_SCOPE;
  if (raw.includes(':')) {
    const idx = raw.indexOf(':');
    return makeFormScopeKey(raw.slice(0, idx), raw.slice(idx + 1));
  }
  const tail = raw.toUpperCase();
  if (!TAIL_RE.test(tail)) {
    throw new StorageError(`Invalid serial scope "${scope}" (use 'global' or a valid scope key)`, { code: 'invalid_scope' });
  }
  return tail;
}

export function validateScopeSettings({ prefix = '', padding = 5, startNumber = 1 }) {
  if (!PREFIX_RE.test(prefix)) throw new StorageError(`Invalid serial prefix "${prefix}"`, { code: 'invalid_prefix' });
  if (!Number.isInteger(padding) || padding < 0 || padding > 12) {
    throw new StorageError('padding must be an integer between 0 and 12', { code: 'invalid_padding' });
  }
  if (!Number.isSafeInteger(startNumber) || startNumber < 0) {
    throw new StorageError('startNumber must be a non-negative integer', { code: 'invalid_start' });
  }
  return { prefix, padding, startNumber };
}

export function formatSerial(prefix, padding, number) {
  return `${prefix}${String(number).padStart(padding, '0')}`;
}

export function scopeNotFound(scope) {
  return new StorageError(`Serial scope "${scope}" is not configured`, { code: 'scope_not_found', status: 404 });
}
