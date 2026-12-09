import mxDiscrepancyMel from './mx-discrepancy-mel.js';
import techLogForm1 from './tech-log-form1.js';

/**
 * Per-form pure stage hooks (`"hooks": "<id>"` in `form.json`).
 *
 * A hooks module may export:
 *   - `computeStage({ def, stage, values, locked, now, settings }) -> { [calculatedField]: value }`
 *   - `validateStage({ def, stage, values, locked, now, settings }) -> string[]`
 *
 * `computeStage` may only return fields owned by the active stage with `"type": "calculated"`.
 */
const HOOKS = {
  'mx-discrepancy-mel': mxDiscrepancyMel,
  'tech-log-form1': techLogForm1,
};

export const HOOK_NAMES = Object.freeze(Object.keys(HOOKS));

const registryMap = new Map(Object.entries(HOOKS));

/** Register a hooks implementation dynamically (used by unit/integration tests). */
export function registerFormHooks(id, impl) {
  registryMap.set(id, impl);
}

export function unregisterFormHooks(id) {
  if (!HOOK_NAMES.includes(id)) registryMap.delete(id);
}

export function hooksFor(def) {
  if (def.hooks === undefined || def.hooks === null) return null;
  if (typeof def.hooks !== 'string' || !def.hooks.trim()) {
    throw new Error(`Invalid form hooks "${def.hooks}" for ${def.id}`);
  }
  const impl = registryMap.get(def.hooks);
  if (!impl) throw new Error(`Unknown form hooks "${def.hooks}" for ${def.id}`);
  return impl;
}

/**
 * Execute `hooks.computeStage` and enforce that every returned key belongs to `stage`
 * and is declared `"type": "calculated"` in `def.fields`. Any violation throws a 500 Error.
 */
export function runComputeStage({ form, stage, values, locked = {}, now = new Date(), settings = {} }) {
  const hooks = form.hooks ?? hooksFor(form.def);
  if (!hooks || typeof hooks.computeStage !== 'function') return {};
  const raw = hooks.computeStage({ def: form.def, stage, values, locked, now, settings });
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error(`Hook computeStage for "${form.def.id}" must return a plain object`), { status: 500 });
  }
  const owned = new Set(stage.fieldNames);
  const byName = form.fieldsByName || new Map((form.def.fields || []).map((f) => [f.name, f]));
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!owned.has(key)) {
      throw Object.assign(
        new Error(`Hook computeStage for "${form.def.id}" returned field "${key}" not owned by stage "${stage.id}"`),
        { status: 500 },
      );
    }
    const fieldDef = byName.get(key);
    if (!fieldDef || fieldDef.type !== 'calculated') {
      throw Object.assign(
        new Error(`Hook computeStage for "${form.def.id}" returned non-calculated field "${key}"`),
        { status: 500 },
      );
    }
    if (val !== undefined && val !== null && val !== '') {
      out[key] = typeof val === 'boolean' ? val : String(val);
    }
  }
  return out;
}

/** Execute `hooks.validateStage` (runs after declarative `rules`, on sign and skip only). */
export function runValidateStage({ form, stage, values, locked = {}, now = new Date(), settings = {} }) {
  const hooks = form.hooks ?? hooksFor(form.def);
  if (!hooks || typeof hooks.validateStage !== 'function') return [];
  const errs = hooks.validateStage({ def: form.def, stage, values, locked, now, settings });
  if (!errs) return [];
  if (!Array.isArray(errs)) {
    throw Object.assign(new Error(`Hook validateStage for "${form.def.id}" must return an array of strings`), { status: 500 });
  }
  return errs.filter((e) => typeof e === 'string' && e.trim()).map((e) => e.trim());
}
