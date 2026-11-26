import { GLOBAL_SCOPE, isDocumentScope, normalizeScope, validateScopeSettings } from '../storage/serials.js';

/** Stamp text before signing. Drafts and previews never allocate a number. */
export const DRAFT_SERIAL = 'DRAFT';
export const SERIAL_SCHEMES = ['per-tail', 'global'];

/**
 * Problems with a form's "serial" block (empty when valid). Shape:
 *   { scheme: 'per-tail' | 'global', scopeField?, prefix?, padding?, startNumber?,
 *     stamp: { page?, rect: [x, y, w, h] } }
 * `prefix` may contain {tail} (the full tail) or {tail:N} (its last N characters); it only
 * seeds a scope the first time a number is issued for it. After that the stored scope wins.
 */
export function serialConfigErrors(def) {
  const s = def.serial;
  if (s === undefined) return [];
  const errors = [];
  if (!s || typeof s !== 'object') return ['serial must be an object'];
  if (!SERIAL_SCHEMES.includes(s.scheme)) errors.push(`serial.scheme must be one of ${SERIAL_SCHEMES.join(', ')}`);
  if (s.scheme === 'per-tail' && !(def.fields || []).some((f) => f.name === s.scopeField)) {
    errors.push(`serial.scopeField "${s.scopeField}" must name a field`);
  }
  try {
    validateScopeSettings(scopeDefaults(def, 'N000AA'));
  } catch (err) {
    errors.push(`serial: ${err.message}`);
  }
  const rect = s.stamp?.rect;
  if (!Array.isArray(rect) || rect.length !== 4 || rect.some((n) => typeof n !== 'number')) {
    errors.push('serial.stamp.rect must be [x, y, width, height]');
  }
  return errors;
}

/**
 * Validation problems that block issuing a serial for this data. A per-tail form needs a tail
 * that is a valid scope; the check runs before signing so a bad tail never reaches the allocator.
 */
export function serialDataErrors(def, data) {
  const s = def.serial;
  if (!s || s.scheme !== 'per-tail') return [];
  const tail = data[s.scopeField];
  if (!tail) return [`${s.scopeField} is required to issue a serial number`];
  try {
    if (normalizeScope(tail) === GLOBAL_SCOPE) throw new Error();
  } catch {
    return [`${s.scopeField} must be 1-10 letters, digits or dashes to issue a serial number`];
  }
  if (isDocumentScope(tail)) return [`${s.scopeField} "${normalizeScope(tail)}" is reserved for document serials`];
  return [];
}

export function serialScopeFor(def, data) {
  return def.serial.scheme === 'global' ? GLOBAL_SCOPE : normalizeScope(data[def.serial.scopeField]);
}

/** Settings used to create a scope on its first issue: prefix template, padding and START. */
export function scopeDefaults(def, scope) {
  const { prefix = '', padding = 5, startNumber = 1 } = def.serial;
  return { prefix: expandPrefix(prefix, scope), padding, startNumber };
}

export function expandPrefix(template, scope) {
  const tail = scope === GLOBAL_SCOPE ? '' : scope;
  return String(template).replace(/\{tail(?::(\d+))?\}/g, (_, n) => (n ? tail.slice(-Number(n)) : tail));
}

/**
 * Issue the next serial for a signed submission through the repository's transactional
 * allocator. The scope is created with the form's defaults if this is its first number.
 */
export async function issueSerial(repo, def, data, { submissionId = null, issuedBy = null } = {}) {
  const scope = serialScopeFor(def, data);
  await repo.ensureSerialScope({ scope, ...scopeDefaults(def, scope), actorUserId: issuedBy });
  return repo.allocateSerial({ scope, submissionId, issuedBy });
}
