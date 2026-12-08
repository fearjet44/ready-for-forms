/**
 * Multi-step / multi-signature stage helpers (pure; no I/O).
 *
 * form.json shape:
 *   "stages": [
 *     { "id": "inspect", "title": "Inspection", "sections": ["inspection"], "fields": ["extra_field"],
 *       "signature": "inspector_signature", "intent": "I certify ...", "requirePin": true,
 *       "roles": ["admin", "mechanic"], "allowSameSigner": false, "deliver": false }
 *   ]
 * `stages` is mutually exclusive with `signing`. Every field belongs to exactly one stage,
 * either named in `fields` or through a `sections` shorthand (field.section matches).
 */

export const STAGE_ROLES = Object.freeze(['admin', 'pilot', 'mechanic']);
const STAGE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;

export const hasStages = (def) => Array.isArray(def?.stages) && def.stages.length > 0;

/**
 * Normalize stage descriptors and the field -> stage map. Lenient: unowned/overlapping
 * fields are reported by stageConfigErrors; here the first owning stage wins.
 */
export function resolveStages(def) {
  const raw = Array.isArray(def?.stages) ? def.stages : [];
  const fieldToStage = new Map();
  const stages = raw.map((s, index) => {
    const sectionIds = new Set(Array.isArray(s?.sections) ? s.sections : []);
    const explicit = new Set(Array.isArray(s?.fields) ? s.fields : []);
    const fieldNames = [];
    for (const f of def.fields || []) {
      if (explicit.has(f.name) || (f.section !== undefined && sectionIds.has(f.section))) {
        fieldNames.push(f.name);
        if (!fieldToStage.has(f.name)) fieldToStage.set(f.name, index);
      }
    }
    return {
      index,
      id: s?.id,
      title: typeof s?.title === 'string' && s.title.trim() ? s.title : s?.id,
      signature: s?.signature,
      intent: s?.intent || null,
      requirePin: s?.requirePin === true,
      roles: Array.isArray(s?.roles) ? s.roles : [...STAGE_ROLES],
      allowSameSigner: s?.allowSameSigner !== false,
      deliver: s?.deliver === true,
      fieldNames,
    };
  });
  return { stages, fieldToStage };
}

/** Problems with a form's "stages" block (empty when valid or absent). */
export function stageConfigErrors(def) {
  if (def.stages === undefined) return [];
  const errors = [];
  if (def.signing !== undefined) errors.push('stages and signing are mutually exclusive');
  if (!Array.isArray(def.stages) || !def.stages.length) return [...errors, 'stages must be a non-empty array'];
  const fields = def.fields || [];
  const byName = new Map(fields.map((f) => [f.name, f]));
  const seenIds = new Set();

  for (const [i, s] of def.stages.entries()) {
    const where = `stages[${i}]`;
    if (!s || typeof s !== 'object') {
      errors.push(`${where}: must be an object`);
      continue;
    }
    if (typeof s.id !== 'string' || !STAGE_ID_RE.test(s.id)) errors.push(`${where}: id must match ${STAGE_ID_RE}`);
    else if (seenIds.has(s.id)) errors.push(`${where}: duplicate id "${s.id}"`);
    else seenIds.add(s.id);
    if (s.title !== undefined && (typeof s.title !== 'string' || !s.title.trim())) errors.push(`${where}: title must be a non-empty string`);
    if (s.intent !== undefined && (typeof s.intent !== 'string' || !s.intent.trim())) errors.push(`${where}: intent must be a non-empty string`);
    for (const key of ['requirePin', 'allowSameSigner', 'deliver']) {
      if (s[key] !== undefined && typeof s[key] !== 'boolean') errors.push(`${where}: ${key} must be a boolean`);
    }
    if (s.roles !== undefined) {
      if (!Array.isArray(s.roles) || !s.roles.length || s.roles.some((r) => !STAGE_ROLES.includes(r))) {
        errors.push(`${where}: roles must be a non-empty subset of ${STAGE_ROLES.join(', ')}`);
      }
    }
    if (s.fields !== undefined && (!Array.isArray(s.fields) || s.fields.some((n) => !byName.has(n)))) {
      errors.push(`${where}: fields must name existing fields`);
    }
    if (s.sections !== undefined) {
      const known = new Set((def.sections || []).map((x) => x.id));
      if (!Array.isArray(s.sections) || s.sections.some((n) => !known.has(n))) errors.push(`${where}: sections must name existing sections`);
    }
    if (!(s.fields?.length || s.sections?.length)) errors.push(`${where}: needs fields and/or sections`);
    const sig = byName.get(s.signature);
    if (!sig || sig.widget !== 'signature') errors.push(`${where}: signature must name a signature field`);
  }
  if (errors.length) return errors;

  const { stages, fieldToStage } = resolveStages(def);
  const claims = new Map();
  for (const s of stages) {
    for (const name of s.fieldNames) {
      claims.set(name, [...(claims.get(name) || []), s.id]);
    }
  }
  for (const f of fields) {
    const owners = claims.get(f.name) || [];
    if (!owners.length) errors.push(`field "${f.name}" does not belong to any stage`);
    else if (owners.length > 1) errors.push(`field "${f.name}" belongs to several stages (${owners.join(', ')})`);
  }
  for (const s of stages) {
    if (fieldToStage.get(s.signature) !== s.index) errors.push(`stage "${s.id}": signature field "${s.signature}" must belong to the stage`);
    const extra = s.fieldNames.filter((n) => n !== s.signature && byName.get(n).widget === 'signature');
    if (extra.length) errors.push(`stage "${s.id}": only its own signature field may use the signature widget (also: ${extra.join(', ')})`);
  }
  if (def.handler && def.handler !== 'generic') errors.push('stages require the generic form handler');
  if (def.serial?.scopeField) {
    const idx = fieldToStage.get(def.serial.scopeField);
    if (idx !== undefined && idx !== 0) errors.push(`serial.scopeField "${def.serial.scopeField}" must belong to the first stage`);
  }
  for (const f of fields) {
    if (f.widget !== 'checkbox' || !f.whenChecked) continue;
    for (const target of Object.keys(f.whenChecked)) {
      if (fieldToStage.get(target) !== fieldToStage.get(f.name)) {
        errors.push(`field "${f.name}": whenChecked target "${target}" must belong to the same stage`);
      }
    }
  }
  return errors;
}

/** Field-name set owned by one stage. */
export const stageFieldSet = (stage) => new Set(stage.fieldNames);
