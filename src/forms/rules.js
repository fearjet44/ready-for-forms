import { hasStages, isSkipScalar, resolveStages } from './stages.js';

/**
 * Declarative cross-field validation rules for `form.json` (pure; no I/O).
 *
 * Supported v1 rule types:
 *   - `exactlyOne`:    exactly 1 of `fields` must be non-empty / checked
 *   - `atMostOne`:     0 or 1 of `fields` may be non-empty / checked
 *   - `requiredWhen`:  every field in `fields` must be non-empty / checked when `when` matches
 *   - `forbiddenWhen`: every field in `fields` must be empty / unchecked when `when` matches
 *
 * `when` shape: `{ field, equals | notEquals | in }`. Unchecked checkboxes evaluate as `false`
 * and empty inputs evaluate as `""`.
 */

export const RULE_TYPES = Object.freeze(['exactlyOne', 'atMostOne', 'requiredWhen', 'forbiddenWhen']);
const WHEN_OPS = ['equals', 'notEquals', 'in'];

function effectiveValue(fieldDef, values, fieldName) {
  const raw = values ? values[fieldName] : undefined;
  if (fieldDef?.widget === 'checkbox') return raw === true;
  if (raw === undefined || raw === null) return '';
  return raw;
}

function scalarMatch(actual, expected, isCheckbox) {
  if (isCheckbox || typeof expected === 'boolean') return (actual === true) === expected;
  if (typeof expected === 'number') {
    if (actual === '' || actual === undefined || actual === null) return false;
    return Number(actual) === expected;
  }
  return String(actual ?? '') === expected;
}

export function matchesRuleWhen(when, values, byName) {
  if (!when) return true;
  const fieldDef = byName.get(when.field);
  const actual = effectiveValue(fieldDef, values, when.field);
  const isCheckbox = fieldDef?.widget === 'checkbox';
  if ('equals' in when) return scalarMatch(actual, when.equals, isCheckbox);
  if ('notEquals' in when) return !scalarMatch(actual, when.notEquals, isCheckbox);
  if ('in' in when) return when.in.some((item) => scalarMatch(actual, item, isCheckbox));
  return false;
}

function isFieldPresent(fieldDef, values, name) {
  const raw = values ? values[name] : undefined;
  if (fieldDef?.widget === 'checkbox') return raw === true;
  return raw !== undefined && raw !== null && String(raw).trim() !== '';
}

function evaluateOneRule(rule, values, byName) {
  if (rule.when && !matchesRuleWhen(rule.when, values, byName)) return [];
  const present = rule.fields.filter((name) => isFieldPresent(byName.get(name), values, name));

  if (rule.type === 'exactlyOne') {
    if (present.length !== 1) {
      return [rule.message || `Choose exactly one of: ${rule.fields.join(', ')}`];
    }
    return [];
  }
  if (rule.type === 'atMostOne') {
    if (present.length > 1) {
      return [rule.message || `Choose at most one of: ${rule.fields.join(', ')}`];
    }
    return [];
  }
  if (rule.type === 'requiredWhen') {
    const missing = rule.fields.filter((name) => !present.includes(name));
    if (!missing.length) return [];
    if (rule.message) return [rule.message];
    return missing.map((name) => `${name} is required`);
  }
  if (rule.type === 'forbiddenWhen') {
    if (!present.length) return [];
    if (rule.message) return [rule.message];
    return present.map((name) => `${name} is not allowed`);
  }
  return [];
}

/** Boot-time validation errors for `def.rules` (empty when valid or absent). */
export function ruleConfigErrors(def) {
  if (def.rules === undefined) return [];
  if (!Array.isArray(def.rules)) return ['rules must be an array'];
  const errors = [];
  const fields = def.fields || [];
  const byName = new Map(fields.map((f) => [f.name, f]));
  const staged = hasStages(def) ? resolveStages(def) : null;

  for (const [i, r] of def.rules.entries()) {
    const where = `rules[${i}]`;
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      errors.push(`${where}: must be an object`);
      continue;
    }
    if (!RULE_TYPES.includes(r.type)) {
      errors.push(`${where}: type must be one of ${RULE_TYPES.join(', ')}`);
      continue;
    }
    if (!Array.isArray(r.fields) || !r.fields.length || r.fields.some((n) => typeof n !== 'string')) {
      errors.push(`${where}: fields must be a non-empty array of field names`);
      continue;
    }
    if (new Set(r.fields).size !== r.fields.length) {
      errors.push(`${where}: fields must not contain duplicates`);
    }
    const unknown = r.fields.filter((n) => !byName.has(n));
    if (unknown.length) {
      errors.push(`${where}: unknown field(s): ${unknown.join(', ')}`);
      continue;
    }
    if (r.message !== undefined && (typeof r.message !== 'string' || !r.message.trim())) {
      errors.push(`${where}: message must be a non-empty string`);
    }

    const needsWhen = r.type === 'requiredWhen' || r.type === 'forbiddenWhen';
    if (needsWhen && r.when === undefined) {
      errors.push(`${where}: ${r.type} requires a "when" condition`);
      continue;
    }

    let whenFieldOk = false;
    if (r.when !== undefined) {
      if (!r.when || typeof r.when !== 'object' || Array.isArray(r.when)) {
        errors.push(`${where}: when must be an object`);
      } else {
        if (typeof r.when.field !== 'string' || !byName.has(r.when.field)) {
          errors.push(`${where}: when.field must name an existing field`);
        } else {
          whenFieldOk = true;
        }
        const ops = WHEN_OPS.filter((op) => op in r.when);
        if (ops.length !== 1) {
          errors.push(`${where}: when must specify exactly one of ${WHEN_OPS.join(', ')}`);
        } else {
          const op = ops[0];
          if (op === 'in') {
            if (!Array.isArray(r.when.in) || !r.when.in.length || r.when.in.some((x) => !isSkipScalar(x))) {
              errors.push(`${where}: when.in must be a non-empty array of scalars`);
            }
          } else if (!isSkipScalar(r.when[op])) {
            errors.push(`${where}: when.${op} must be a boolean, string, or number`);
          }
        }
      }
    }

    if (staged) {
      const stageIndices = [...new Set(r.fields.map((n) => staged.fieldToStage.get(n)).filter((x) => x !== undefined))];
      if (stageIndices.length > 1) {
        const names = stageIndices.map((idx) => staged.stages[idx]?.id ?? idx);
        errors.push(`${where}: all fields of a rule must belong to one stage (spans ${names.join(', ')})`);
      } else if (stageIndices.length === 1 && whenFieldOk) {
        const ruleStageIdx = stageIndices[0];
        const whenStageIdx = staged.fieldToStage.get(r.when.field);
        if (whenStageIdx !== undefined && whenStageIdx > ruleStageIdx) {
          errors.push(`${where}: when.field "${r.when.field}" must belong to stage "${staged.stages[ruleStageIdx].id}" or an earlier one`);
        }
      }
    }
  }
  return errors;
}

/** Evaluate all rules of a single-stage form against normalized values. */
export function evaluateRules(def, values) {
  if (!Array.isArray(def?.rules) || !def.rules.length) return [];
  const byName = new Map((def.fields || []).map((f) => [f.name, f]));
  const errors = [];
  for (const r of def.rules) {
    errors.push(...evaluateOneRule(r, values, byName));
  }
  return errors;
}

/**
 * Evaluate only the rules whose `fields` belong to `stageIndex`, against the combined
 * locked values of earlier stages plus the active stage's normalized values.
 */
export function evaluateStageRules(def, stageIndex, allValues) {
  if (!Array.isArray(def?.rules) || !def.rules.length) return [];
  const { fieldToStage } = resolveStages(def);
  const byName = new Map((def.fields || []).map((f) => [f.name, f]));
  const errors = [];
  for (const r of def.rules) {
    if (fieldToStage.get(r.fields[0]) !== stageIndex) continue;
    errors.push(...evaluateOneRule(r, allValues, byName));
  }
  return errors;
}
