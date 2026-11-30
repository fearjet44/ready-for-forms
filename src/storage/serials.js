export const GLOBAL_SCOPE = 'global';
const TAIL_RE = /^[A-Z0-9-]{1,10}$/;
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

/** Serial scope is either 'global' or an aircraft tail (normalized to upper case). */
export function normalizeScope(scope) {
  const raw = String(scope ?? '').trim();
  if (raw.toLowerCase() === GLOBAL_SCOPE) return GLOBAL_SCOPE;
  const tail = raw.toUpperCase();
  if (!TAIL_RE.test(tail)) {
    throw new StorageError(`Invalid serial scope "${scope}" (use 'global' or a tail number)`, { code: 'invalid_scope' });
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
