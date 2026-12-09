// Pure declarative formula parser, evaluator, and formatter shared by Node and the browser.
// Zero dependencies, zero eval / Function().

export const FORMULA_FORMATS = Object.freeze(['decimal', 'hh:mm', 'tenths', 'TENTHS']);

const FUNCTIONS = {
  SUM: { min: 1, max: Infinity },
  AVG: { min: 1, max: Infinity },
  MIN: { min: 1, max: Infinity },
  MAX: { min: 1, max: Infinity },
  TIME_DIFF: { min: 2, max: 2 },
  DIFF: { min: 2, max: 2 },
  TENTHS: { min: 1, max: 1 },
  HHMM: { min: 1, max: 1 },
  ROUND: { min: 1, max: 2 },
};

const cleanFloat = (n) => {
  if (!Number.isFinite(n)) return n;
  const r = Number(n.toFixed(9));
  return Object.is(r, -0) ? 0 : r;
};

/**
 * Form 1 minutes-to-tenths conversion table:
 * 0–2 = .0, 3–8 = .1, 9–14 = .2, 15–20 = .3, 21–26 = .4, 27–32 = .5,
 * 33–38 = .6, 39–44 = .7, 45–50 = .8, 51–56 = .9, 57–59 = 1.0 (next hour).
 */
export function minutesToTenths(totalMinutes) {
  if (typeof totalMinutes !== 'number' || !Number.isFinite(totalMinutes)) return null;
  const sign = totalMinutes < 0 ? -1 : 1;
  const abs = Math.round(Math.abs(totalMinutes));
  const wholeHours = Math.floor(abs / 60);
  const rem = abs % 60;
  let remTenths;
  if (rem <= 2) remTenths = 0;
  else if (rem >= 57) remTenths = 10;
  else remTenths = Math.floor((rem - 3) / 6) + 1;
  const result = (sign * (wholeHours * 10 + remTenths)) / 10;
  return Object.is(result, -0) ? 0 : result;
}

/**
 * Parse H:MM / HH:MM (or compact HHMM when `allowCompact` is true) into total minutes.
 * Returns null when blank or invalid.
 */
export function parseClockMinutes(raw, { allowCompact = false } = {}) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const colon = /^(\d{1,4}):([0-5]\d)$/.exec(s);
  if (colon) return Number(colon[1]) * 60 + Number(colon[2]);
  if (allowCompact && /^(?:[01]\d|2[0-3])[0-5]\d$|^2400$/.test(s)) {
    return Number(s.slice(0, 2)) * 60 + Number(s.slice(2, 4));
  }
  return null;
}

/** Parse a decimal string (commas/spaces allowed) into a finite number, or null if blank/invalid. */
export function parseDecimalNumber(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const s = String(raw).replace(/[,\s]+/g, '');
  if (!s) return null;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Expand a wildcard (`leg*_flight_total`) or numeric range (`leg1_foo..leg8_foo`) against `fields`. */
export function expandFieldPattern(pattern, fields = []) {
  const names = fields.map((f) => (typeof f === 'string' ? f : f.name));
  const bySet = new Set(names);
  if (typeof pattern !== 'string' || !pattern) return [];

  if (pattern.includes('..')) {
    const parts = pattern.split('..');
    if (parts.length !== 2) return [];
    const [a, b] = parts;
    const mA = /^(.*?)(\d+)([^0-9]*)$/.exec(a);
    const mB = /^(.*?)(\d+)([^0-9]*)$/.exec(b);
    if (!mA || !mB || mA[1] !== mB[1] || mA[3] !== mB[3]) return [];
    const start = Number(mA[2]);
    const end = Number(mB[2]);
    const step = start <= end ? 1 : -1;
    const out = [];
    for (let i = start; step > 0 ? i <= end : i >= end; i += step) {
      const candidate = `${mA[1]}${i}${mA[3]}`;
      if (bySet.has(candidate)) out.push(candidate);
    }
    return out;
  }

  if (pattern.includes('*')) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '\\d+');
    const re = new RegExp(`^${escaped}$`);
    return names.filter((n) => re.test(n));
  }

  return bySet.has(pattern) ? [pattern] : [];
}

function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (src[i] === '.' && src[i + 1] === '.') {
      tokens.push({ type: 'RANGE', value: '..' });
      i += 2;
      continue;
    }
    if ('+-*/(),'.includes(ch)) {
      tokens.push({ type: ch, value: ch });
      i++;
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(src[i + 1] || ''))) {
      let j = i;
      let dots = 0;
      while (j < src.length && (/\d/.test(src[j]) || (src[j] === '.' && src[j + 1] !== '.' && dots === 0))) {
        if (src[j] === '.') dots++;
        j++;
      }
      tokens.push({ type: 'NUMBER', value: Number(src.slice(i, j)) });
      i = j;
      continue;
    }
    if (/[A-Za-z_*]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_*]/.test(src[j])) j++;
      tokens.push({ type: 'IDENT', value: src.slice(i, j) });
      i = j;
      continue;
    }
    throw new Error(`Unexpected character "${ch}" in formula`);
  }
  return tokens;
}

/** Parse a formula expression string into an AST. Throws on syntax errors or unknown functions. */
export function parseFormula(src) {
  if (typeof src !== 'string' || !src.trim()) {
    throw new Error('Formula must be a non-empty string');
  }
  const tokens = tokenize(src);
  if (!tokens.length) throw new Error('Formula is empty');
  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = (type) => {
    const t = peek();
    if (!t || (type && t.type !== type)) {
      throw new Error(`Expected ${type || 'token'}, got ${t ? t.value : 'end of formula'}`);
    }
    pos++;
    return t;
  };

  function parseAdd() {
    let left = parseMul();
    while (peek() && (peek().type === '+' || peek().type === '-')) {
      const op = consume().type;
      left = { type: 'binary', op, left, right: parseMul() };
    }
    return left;
  }

  function parseMul() {
    let left = parseUnary();
    while (peek() && (peek().type === '*' || peek().type === '/')) {
      const op = consume().type;
      left = { type: 'binary', op, left, right: parseUnary() };
    }
    return left;
  }

  function parseUnary() {
    if (peek() && (peek().type === '+' || peek().type === '-')) {
      const op = consume().type;
      return { type: 'unary', op, arg: parseUnary() };
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const t = peek();
    if (!t) throw new Error('Unexpected end of formula');
    if (t.type === 'NUMBER') {
      consume();
      return { type: 'number', value: t.value };
    }
    if (t.type === '(') {
      consume('(');
      const inner = parseAdd();
      consume(')');
      return inner;
    }
    if (t.type === 'IDENT') {
      consume('IDENT');
      if (peek()?.type === '(') {
        const fn = t.value.toUpperCase();
        const sig = FUNCTIONS[fn];
        if (!sig) throw new Error(`Unknown formula function "${t.value}"`);
        consume('(');
        const args = [];
        if (peek()?.type !== ')') {
          args.push(parseAdd());
          while (peek()?.type === ',') {
            consume(',');
            args.push(parseAdd());
          }
        }
        consume(')');
        if (args.length < sig.min || args.length > sig.max) {
          throw new Error(`${fn}() expects ${sig.min === sig.max ? sig.min : `${sig.min}+`} argument(s), got ${args.length}`);
        }
        return { type: 'call', name: fn, args };
      }
      if (peek()?.type === 'RANGE') {
        consume('RANGE');
        const endTok = consume('IDENT');
        return { type: 'range', pattern: `${t.value}..${endTok.value}` };
      }
      if (t.value.includes('*')) {
        return { type: 'wildcard', pattern: t.value };
      }
      return { type: 'field', name: t.value };
    }
    throw new Error(`Unexpected token "${t.value}" in formula`);
  }

  const ast = parseAdd();
  if (pos < tokens.length) throw new Error(`Unexpected token "${tokens[pos].value}" in formula`);
  return ast;
}

/** Return `{ fields, unknown }` referenced by a parsed formula AST against `fields`. */
export function formulaDependencies(ast, fields = []) {
  const known = new Set(fields.map((f) => (typeof f === 'string' ? f : f.name)));
  const deps = new Set();
  const unknown = new Set();

  function walk(node) {
    if (!node) return;
    if (node.type === 'field') {
      if (known.has(node.name)) deps.add(node.name);
      else unknown.add(node.name);
    } else if (node.type === 'wildcard' || node.type === 'range') {
      const matched = expandFieldPattern(node.pattern, fields);
      if (!matched.length) unknown.add(node.pattern);
      else for (const m of matched) deps.add(m);
    } else if (node.type === 'unary') {
      walk(node.arg);
    } else if (node.type === 'binary') {
      walk(node.left);
      walk(node.right);
    } else if (node.type === 'call') {
      for (const a of node.args) walk(a);
    }
  }
  walk(ast);
  return { fields: [...deps], unknown: [...unknown] };
}

function toTypedValue(raw) {
  if (raw && typeof raw === 'object' && (raw.kind === 'number' || raw.kind === 'time')) return raw;
  if (raw === undefined || raw === null || raw === false) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.includes(':')) {
    const mins = parseClockMinutes(s);
    return mins === null ? null : { kind: 'time', minutes: mins };
  }
  const num = parseDecimalNumber(s);
  return num === null ? null : { kind: 'number', value: num };
}

const asHours = (v) => (v.kind === 'time' ? v.minutes / 60 : v.value);

function addTyped(a, b) {
  if (a === null && b === null) return null;
  if (a === null) return b;
  if (b === null) return a;
  if (a.kind === 'time' && b.kind === 'time') return { kind: 'time', minutes: a.minutes + b.minutes };
  if (a.kind === 'number' && b.kind === 'number') return { kind: 'number', value: cleanFloat(a.value + b.value) };
  return { kind: 'number', value: cleanFloat(asHours(a) + asHours(b)) };
}

function subTyped(a, b) {
  if (a === null || b === null) return null;
  if (a.kind === 'time' && b.kind === 'time') return { kind: 'time', minutes: a.minutes - b.minutes };
  if (a.kind === 'number' && b.kind === 'number') return { kind: 'number', value: cleanFloat(a.value - b.value) };
  return { kind: 'number', value: cleanFloat(asHours(a) - asHours(b)) };
}

function evalAst(ast, fields, rawValues, typedCache) {
  function rawOfArg(node) {
    if (node.type === 'field') return rawValues[node.name];
    const v = evalNode(node);
    if (!v) return null;
    return v.kind === 'time' ? `${Math.floor(v.minutes / 60)}:${String(Math.abs(v.minutes) % 60).padStart(2, '0')}` : v.value;
  }

  function expandArg(node) {
    if (node.type === 'wildcard' || node.type === 'range') {
      return expandFieldPattern(node.pattern, fields).map((name) =>
        typedCache.has(name) ? typedCache.get(name) : toTypedValue(rawValues[name]),
      );
    }
    return [evalNode(node)];
  }

  function evalNode(node) {
    if (node.type === 'number') return { kind: 'number', value: node.value };
    if (node.type === 'field') {
      if (typedCache.has(node.name)) return typedCache.get(node.name);
      return toTypedValue(rawValues[node.name]);
    }
    if (node.type === 'unary') {
      const v = evalNode(node.arg);
      if (!v) return null;
      if (node.op === '+') return v;
      return v.kind === 'time' ? { kind: 'time', minutes: -v.minutes } : { kind: 'number', value: cleanFloat(-v.value) };
    }
    if (node.type === 'binary') {
      const left = evalNode(node.left);
      const right = evalNode(node.right);
      if (node.op === '+') return addTyped(left, right);
      if (node.op === '-') return subTyped(left, right);
      if (left === null || right === null) return null;
      if (node.op === '*') {
        if (left.kind === 'time' && right.kind === 'number') return { kind: 'time', minutes: cleanFloat(left.minutes * right.value) };
        if (right.kind === 'time' && left.kind === 'number') return { kind: 'time', minutes: cleanFloat(left.value * right.minutes) };
        return { kind: 'number', value: cleanFloat(asHours(left) * asHours(right)) };
      }
      if (node.op === '/') {
        const denom = asHours(right);
        if (denom === 0) return null;
        return { kind: 'number', value: cleanFloat(asHours(left) / denom) };
      }
      return null;
    }
    if (node.type === 'call') {
      if (node.name === 'TIME_DIFF') {
        const endMin = parseClockMinutes(rawOfArg(node.args[0]), { allowCompact: true });
        const startMin = parseClockMinutes(rawOfArg(node.args[1]), { allowCompact: true });
        if (endMin === null || startMin === null || endMin > 1440 || startMin > 1440) return null;
        let diff = endMin - startMin;
        if (diff < 0) diff += 1440;
        return { kind: 'time', minutes: diff };
      }
      if (node.name === 'DIFF') {
        return subTyped(evalNode(node.args[0]), evalNode(node.args[1]));
      }
      if (node.name === 'TENTHS') {
        const v = evalNode(node.args[0]);
        if (!v) return null;
        if (v.kind === 'time') return { kind: 'number', value: minutesToTenths(v.minutes) };
        return { kind: 'number', value: cleanFloat(Math.round(v.value * 10) / 10) };
      }
      if (node.name === 'HHMM') {
        const v = evalNode(node.args[0]);
        if (!v) return null;
        if (v.kind === 'time') return v;
        return { kind: 'time', minutes: Math.round(v.value * 60) };
      }
      if (node.name === 'ROUND') {
        const v = evalNode(node.args[0]);
        if (!v) return null;
        const digitsNode = node.args[1] ? evalNode(node.args[1]) : { kind: 'number', value: 0 };
        const digits = digitsNode ? Math.max(0, Math.min(6, Math.trunc(asHours(digitsNode)))) : 0;
        const n = Number(asHours(v).toFixed(digits));
        return { kind: 'number', value: Object.is(n, -0) ? 0 : n };
      }
      const items = node.args.flatMap(expandArg).filter((v) => v !== null);
      if (!items.length) return null;
      if (node.name === 'SUM') {
        if (items.every((x) => x.kind === 'time')) {
          return { kind: 'time', minutes: items.reduce((acc, x) => acc + x.minutes, 0) };
        }
        return { kind: 'number', value: cleanFloat(items.reduce((acc, x) => acc + asHours(x), 0)) };
      }
      if (node.name === 'AVG') {
        if (items.every((x) => x.kind === 'time')) {
          return { kind: 'time', minutes: cleanFloat(items.reduce((acc, x) => acc + x.minutes, 0) / items.length) };
        }
        return { kind: 'number', value: cleanFloat(items.reduce((acc, x) => acc + asHours(x), 0) / items.length) };
      }
      if (node.name === 'MIN') {
        const nums = items.map(asHours);
        const min = Math.min(...nums);
        return items.every((x) => x.kind === 'time')
          ? { kind: 'time', minutes: Math.min(...items.map((x) => x.minutes)) }
          : { kind: 'number', value: cleanFloat(min) };
      }
      if (node.name === 'MAX') {
        const nums = items.map(asHours);
        const max = Math.max(...nums);
        return items.every((x) => x.kind === 'time')
          ? { kind: 'time', minutes: Math.max(...items.map((x) => x.minutes)) }
          : { kind: 'number', value: cleanFloat(max) };
      }
    }
    return null;
  }

  return evalNode(ast);
}

/** Format a typed formula result (`number` or `time`) as `hh:mm`, `tenths`/`TENTHS`, or `decimal`. */
export function formatFormulaValue(typedVal, { format = 'decimal', precision } = {}) {
  if (!typedVal) return '';
  const fmt = String(format || 'decimal').toLowerCase();
  if (fmt === 'hh:mm') {
    const total = Math.round(typedVal.kind === 'time' ? typedVal.minutes : typedVal.value * 60);
    if (!Number.isFinite(total)) return '';
    const sign = total < 0 ? '-' : '';
    const abs = Math.abs(total);
    const h = Math.floor(abs / 60);
    const m = abs % 60;
    return `${sign}${h}:${String(m).padStart(2, '0')}`;
  }
  if (fmt === 'tenths') {
    const val = typedVal.kind === 'time' ? minutesToTenths(typedVal.minutes) : Math.round(typedVal.value * 10) / 10;
    if (val === null || !Number.isFinite(val)) return '';
    const norm = Object.is(val, -0) ? 0 : val;
    return norm.toFixed(1);
  }
  const val = typedVal.kind === 'time' ? typedVal.minutes / 60 : typedVal.value;
  if (!Number.isFinite(val)) return '';
  if (precision !== undefined && precision !== null) {
    const rounded = Number(val.toFixed(precision));
    return (Object.is(rounded, -0) ? 0 : rounded).toFixed(precision);
  }
  const clean = Number(val.toFixed(6));
  return String(Object.is(clean, -0) ? 0 : clean);
}

function topoSortCalculated(calcFields, fields) {
  const byName = new Map(calcFields.map((f) => [f.name, f]));
  const parsed = new Map();
  const deps = new Map();
  for (const f of calcFields) {
    try {
      const ast = parseFormula(f.formula);
      parsed.set(f.name, ast);
      deps.set(f.name, formulaDependencies(ast, fields).fields.filter((d) => byName.has(d)));
    } catch {
      deps.set(f.name, []);
    }
  }
  const visited = new Set();
  const ordered = [];
  function visit(name, stack = new Set()) {
    if (visited.has(name) || stack.has(name)) return;
    stack.add(name);
    for (const d of deps.get(name) || []) visit(d, stack);
    stack.delete(name);
    visited.add(name);
    ordered.push({ field: byName.get(name), ast: parsed.get(name) });
  }
  for (const f of calcFields) visit(f.name);
  return ordered;
}

/**
 * Evaluate all `type: "calculated"` fields with a `formula` in topological order.
 * Returns `{ [fieldName]: formattedString }` omitting empty outputs.
 */
export function evaluateFormFormulas(def, inputValues = {}, { allowedFields = null } = {}) {
  const fields = def?.fields || [];
  const calcFields = fields.filter((f) => f.type === 'calculated' && typeof f.formula === 'string' && f.formula.trim());
  if (!calcFields.length) return {};

  const allow = allowedFields ? new Set(allowedFields) : null;
  const typedCache = new Map();
  const ordered = topoSortCalculated(calcFields, fields);
  const out = {};

  for (const { field, ast } of ordered) {
    if (!ast) continue;
    const typed = evalAst(ast, fields, inputValues, typedCache);
    typedCache.set(field.name, typed);
    if (allow && !allow.has(field.name)) continue;
    const formatted = formatFormulaValue(typed, { format: field.format, precision: field.precision });
    if (formatted !== '') out[field.name] = formatted;
  }
  return out;
}
