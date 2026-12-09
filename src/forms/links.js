const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export const LINK_CARDINALITIES = Object.freeze(['one', 'many']);
export const LINK_SERIAL_MODES = Object.freeze(['inherit', 'none']);

export const isLinkedForm = (def) => Boolean(def?.link && typeof def.link === 'object' && !Array.isArray(def.link));

/**
 * Validate a form's declarative `link` block (pure, single-form checks).
 * Cross-form checks (parent exists, no nested links, copyFromParent source fields)
 * run in `validateRegistryLinks(formsMap)` after all forms are loaded.
 */
export function linkConfigErrors(def) {
  const link = def?.link;
  if (link === undefined) return [];
  const errors = [];
  if (!link || typeof link !== 'object' || Array.isArray(link)) {
    return ['link must be an object'];
  }
  if (typeof link.parentForm !== 'string' || !ID_RE.test(link.parentForm)) {
    errors.push('link.parentForm must be a valid form id');
  } else if (link.parentForm === def.id) {
    errors.push('link.parentForm cannot reference the form itself');
  }
  if (link.cardinality !== undefined && !LINK_CARDINALITIES.includes(link.cardinality)) {
    errors.push(`link.cardinality must be one of ${LINK_CARDINALITIES.join(', ')}`);
  }
  if (link.serialMode !== undefined && !LINK_SERIAL_MODES.includes(link.serialMode)) {
    errors.push(`link.serialMode must be one of ${LINK_SERIAL_MODES.join(', ')}`);
  }
  if (link.autoCreateParent !== undefined && typeof link.autoCreateParent !== 'boolean') {
    errors.push('link.autoCreateParent must be a boolean');
  }
  const fieldNames = new Set((def.fields || []).map((f) => f.name));
  if (link.copyFromParent !== undefined) {
    if (!link.copyFromParent || typeof link.copyFromParent !== 'object' || Array.isArray(link.copyFromParent)) {
      errors.push('link.copyFromParent must be an object mapping parentField -> childField');
    } else {
      for (const [parentField, childField] of Object.entries(link.copyFromParent)) {
        if (!parentField || typeof parentField !== 'string') {
          errors.push('link.copyFromParent keys must be non-empty field names');
        }
        if (typeof childField !== 'string' || !fieldNames.has(childField)) {
          errors.push(`link.copyFromParent target "${childField}" must name a field in ${def.id}`);
        }
      }
    }
  }
  const mode = link.serialMode ?? 'inherit';
  if (mode === 'inherit' && def.serial?.inheritFromParent !== true) {
    errors.push('link with serialMode "inherit" requires serial.inheritFromParent = true');
  }
  if (mode === 'none' && def.serial?.inheritFromParent === true) {
    errors.push('link with serialMode "none" cannot set serial.inheritFromParent = true');
  }
  return errors;
}

/**
 * Cross-form link validation across the loaded registry. Throws if any linked form
 * references a missing parent, chains a link to another child form, or maps an
 * unknown parent field.
 */
export function validateRegistryLinks(formsMap) {
  const errors = [];
  for (const form of formsMap.values()) {
    const { def } = form;
    if (!isLinkedForm(def)) continue;
    const parent = formsMap.get(def.link.parentForm);
    if (!parent) {
      errors.push(`${def.id}: link.parentForm "${def.link.parentForm}" does not exist`);
      continue;
    }
    if (isLinkedForm(parent.def)) {
      errors.push(`${def.id}: link.parentForm "${def.link.parentForm}" cannot itself be a linked child form`);
    }
    const mode = def.link.serialMode ?? 'inherit';
    if (mode === 'inherit' && (!parent.def.serial || parent.def.serial.inheritFromParent === true)) {
      errors.push(`${def.id}: link.parentForm "${def.link.parentForm}" must define its own serial configuration`);
    }
    if (def.link.copyFromParent) {
      const parentFields = new Set((parent.def.fields || []).map((f) => f.name));
      for (const parentField of Object.keys(def.link.copyFromParent)) {
        if (!parentFields.has(parentField)) {
          errors.push(`${def.id}: link.copyFromParent source "${parentField}" is not a field on ${parent.def.id}`);
        }
      }
    }
  }
  if (errors.length) {
    const err = new Error(`Invalid form links:\n  - ${errors.join('\n  - ')}`);
    err.errors = errors;
    throw err;
  }
}

/** Summary descriptors of all child forms linked to `parentFormId`, sorted by id. */
export function linkedChildrenOf(formsMap, parentFormId) {
  const out = [];
  for (const form of formsMap.values()) {
    const { def } = form;
    if (def.link?.parentForm !== parentFormId) continue;
    out.push({
      id: def.id,
      title: def.title,
      description: def.description || '',
      cardinality: def.link.cardinality || 'many',
      serialMode: def.link.serialMode || 'inherit',
      autoCreateParent: Boolean(def.link.autoCreateParent),
      copyFromParent: def.link.copyFromParent ? { ...def.link.copyFromParent } : {},
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
