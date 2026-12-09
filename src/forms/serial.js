import { GLOBAL_SCOPE, isDocumentScope, normalizeScope, validateScopeSettings } from '../storage/serials.js';

/** Stamp text before signing. Drafts and previews never allocate a number. */
export const DRAFT_SERIAL = 'DRAFT';
export const SERIAL_SCHEMES = ['per-tail', 'global'];
export const DEFAULT_SERIAL_SCHEME = 'per-tail';

/**
 * Resolve the effective serial numbering scheme for a form definition.
 * Org-level settings override `def.serial.scheme` (when the form supports per-tail scopes).
 */
export function resolveSerialScheme(def, orgScheme = null) {
  if (!def?.serial) return null;
  if (orgScheme && SERIAL_SCHEMES.includes(orgScheme)) {
    if (orgScheme === 'per-tail' && !def.serial.scopeField) return 'global';
    return orgScheme;
  }
  return SERIAL_SCHEMES.includes(def.serial.scheme) ? def.serial.scheme : DEFAULT_SERIAL_SCHEME;
}

/**
 * Problems with a form's "serial" block (empty when valid). Shape:
 *   { scheme?: 'per-tail' | 'global', scopeField?, prefix?, padding?, startNumber?,
 *     stamp: { page?, rect: [x, y, w, h] } }
 * `scheme` is optional (configured at org level via /configure/); `prefix` may contain {tail}
 * (the full tail) or {tail:N} (its last N characters); it only seeds a scope the first time a
 * number is issued for it. After that the stored scope wins.
 */
export function serialConfigErrors(def) {
  const s = def.serial;
  if (s === undefined) return [];
  const errors = [];
  if (!s || typeof s !== 'object') return ['serial must be an object'];
  if (s.inheritFromParent !== undefined && typeof s.inheritFromParent !== 'boolean') {
    errors.push('serial.inheritFromParent must be a boolean');
  }
  const rect = s.stamp?.rect;
  if (!Array.isArray(rect) || rect.length !== 4 || rect.some((n) => typeof n !== 'number')) {
    errors.push('serial.stamp.rect must be [x, y, width, height]');
  }
  if (s.inheritFromParent === true) {
    if (!def.link || (def.link.serialMode ?? 'inherit') !== 'inherit') {
      errors.push('serial.inheritFromParent requires link with serialMode "inherit"');
    }
    for (const key of ['prefix', 'padding', 'startNumber', 'scheme', 'scopeField']) {
      if (s[key] !== undefined) errors.push(`serial.${key} cannot be set when serial.inheritFromParent is true`);
    }
    return errors;
  }
  if (s.scheme !== undefined && !SERIAL_SCHEMES.includes(s.scheme)) {
    errors.push(`serial.scheme must be one of ${SERIAL_SCHEMES.join(', ')}`);
  }
  if (s.scheme !== 'global' && !(def.fields || []).some((f) => f.name === s.scopeField)) {
    errors.push(`serial.scopeField "${s.scopeField}" must name a field`);
  }
  try {
    validateScopeSettings(scopeDefaults(def, 'N000AA'));
  } catch (err) {
    errors.push(`serial: ${err.message}`);
  }
  return errors;
}

/** Return the form whose `serial` block owns the counter (the parent form when `inheritFromParent` is true). */
export function resolveSerialOwner(form, registry = null) {
  if (!form?.def?.serial?.inheritFromParent) return form;
  const parentId = form.def.link?.parentForm;
  if (!parentId || !registry) return form;
  return registry.get(parentId);
}

/**
 * Validation problems that block issuing a serial for this data. A per-tail form needs a tail
 * that is a valid scope; the check runs before signing so a bad tail never reaches the allocator.
 */
export function serialDataErrors(def, data, { scheme = null } = {}) {
  const effectiveScheme = resolveSerialScheme(def, scheme);
  if (effectiveScheme !== 'per-tail') return [];
  const s = def.serial;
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

export function serialScopeFor(def, data, { scheme = null } = {}) {
  return resolveSerialScheme(def, scheme) === 'global' ? GLOBAL_SCOPE : normalizeScope(data[def.serial.scopeField]);
}

/** Settings used to create a scope on its first issue: prefix template, padding and START. */
export function scopeDefaults(def, scope) {
  const { prefix = '', padding = 5, startNumber = 1 } = def.serial;
  const expanded = expandPrefix(prefix, scope);
  const effectivePrefix = scope === GLOBAL_SCOPE && expanded.trim() === '' ? '' : expanded;
  return { prefix: effectivePrefix, padding, startNumber };
}

export function expandPrefix(template, scope) {
  const tail = scope === GLOBAL_SCOPE ? '' : scope;
  return String(template).replace(/\{tail(?::(\d+))?\}/g, (_, n) => (n ? tail.slice(-Number(n)) : tail));
}

/**
 * Issue the next serial for a signed submission through the repository's transactional
 * allocator. The scope is created with the form's defaults if this is its first number.
 */
export async function issueSerial(repo, def, data, { submissionId = null, issuedBy = null, scheme = null } = {}) {
  const scope = serialScopeFor(def, data, { scheme });
  await repo.ensureSerialScope({ scope, ...scopeDefaults(def, scope), actorUserId: issuedBy });
  return repo.allocateSerial({ scope, submissionId, issuedBy });
}
