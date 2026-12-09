import {
  FORMULA_FORMATS,
  evaluateFormFormulas,
  expandFieldPattern,
  formatFormulaValue,
  formulaDependencies,
  minutesToTenths,
  parseClockMinutes,
  parseDecimalNumber,
  parseFormula,
} from '../../public/formulas.js';
import { hasStages, resolveStages } from './stages.js';

export {
  FORMULA_FORMATS,
  evaluateFormFormulas,
  expandFieldPattern,
  formatFormulaValue,
  formulaDependencies,
  minutesToTenths,
  parseClockMinutes,
  parseDecimalNumber,
  parseFormula,
};

/**
 * Boot-time validation for `formula`, `format`, and `precision` on `def.fields`.
 * Calculated fields without `formula` (e.g. per-form hooks) are left untouched.
 */
export function formulaConfigErrors(def) {
  const fields = def?.fields || [];
  const errors = [];
  const depsByCalc = new Map();

  for (const f of fields) {
    const where = `field "${f.name}"`;
    const hasAnyProp = f.formula !== undefined || f.format !== undefined || f.precision !== undefined;
    if (f.type !== 'calculated') {
      if (hasAnyProp) errors.push(`${where}: formula/format/precision are only allowed on type "calculated" fields`);
      continue;
    }
    if (f.format !== undefined && !FORMULA_FORMATS.includes(f.format)) {
      errors.push(`${where}: format must be one of ${FORMULA_FORMATS.join(', ')}`);
    }
    if (f.precision !== undefined && (!Number.isInteger(f.precision) || f.precision < 0 || f.precision > 6)) {
      errors.push(`${where}: precision must be an integer between 0 and 6`);
    }
    if (f.formula === undefined) continue;
    if (typeof f.formula !== 'string' || !f.formula.trim()) {
      errors.push(`${where}: formula must be a non-empty string`);
      continue;
    }
    let ast;
    try {
      ast = parseFormula(f.formula);
    } catch (err) {
      errors.push(`${where}: invalid formula (${err.message})`);
      continue;
    }
    const { fields: deps, unknown } = formulaDependencies(ast, fields);
    if (unknown.length) {
      errors.push(`${where}: formula references unknown field(s) ${unknown.join(', ')}`);
    }
    depsByCalc.set(f.name, deps);
  }

  // Cycle detection across calculated fields (3-color DFS)
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  function dfs(name) {
    const c = color.get(name) || 0;
    if (c === 1) return name;
    if (c === 2) return null;
    color.set(name, 1);
    for (const dep of depsByCalc.get(name) || []) {
      if (!depsByCalc.has(dep)) continue;
      const cyc = dfs(dep);
      if (cyc) return cyc;
    }
    color.set(name, 2);
    return null;
  }
  for (const name of depsByCalc.keys()) {
    const cyc = dfs(name);
    if (cyc) {
      errors.push(`calculated formula cycle involving "${cyc}"`);
      break;
    }
  }

  // Multi-stage forms: calculated fields cannot depend on fields in later stages
  if (hasStages(def) && depsByCalc.size) {
    const { fieldToStage } = resolveStages(def);
    for (const [calcName, deps] of depsByCalc) {
      const calcStage = fieldToStage.get(calcName);
      if (calcStage === undefined) continue;
      for (const dep of deps) {
        const depStage = fieldToStage.get(dep);
        if (depStage !== undefined && depStage > calcStage) {
          errors.push(`field "${calcName}": formula cannot reference later-stage field "${dep}"`);
        }
      }
    }
  }

  return errors;
}
