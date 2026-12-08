// Pure UI logic shared by the browser modules and node tests. No DOM access here.
// Flight-level fields: kept by "Next person", cleared only by the flight-section "Clear".
export const FLIGHT_FIELDS = ['tail', 'date', 'depAirport', 'arrAirport'];
// Per-person fields: cleared by "Next person", never by flight "Clear".
export const PERSON_TEXT_FIELDS = ['printedName', 'behalfOf', 'role'];
export const PERSON_OTHER = ['option (Traveler / On behalf of)', 'affirm (truthfulness)', 'signature canvas', 'signDate → today', 'to → DEFAULT_TO_EMAIL', 'messages + Download PDF link'];

// Only allow same-origin relative paths for post-login redirects.
export function safeNextUrl(raw) {
  const s = String(raw || '').trim();
  if (!s.startsWith('/') || s.startsWith('//') || /[\\\x00-\x1f\x7f]/.test(s)) return '/';
  return s;
}

export const needsNextConfirm = ({ inked, submitted }) => Boolean(inked && !submitted);
export const flightHasContent = (values) => FLIGHT_FIELDS.some((k) => String(values[k] || '').trim() !== '');
// Submit button label from the server's runtime /api/config. Unknown/missing config => dry-run label (fail safe).
export const SUBMIT_LABEL_LIVE = 'Create PDF & send';
export const SUBMIT_LABEL_DRY = 'Create PDF (dry run)';
export const submitLabel = (config) => (config && config.dryRun === false ? SUBMIT_LABEL_LIVE : SUBMIT_LABEL_DRY);

// Circled-option toggles (form.json widget "choice"). Single-select acts like a radio button that
// can be cleared: tapping the selected option clears it, tapping another replaces it. Multi-select
// toggles each option independently and keeps the printed order. Values are space-separated.
export function toggleChoice(current, option, { multiple = false, options = [] } = {}) {
  const tokens = String(current || '').split(/[\s,/]+/).filter(Boolean);
  const on = tokens.includes(option);
  if (!multiple) return on ? '' : option;
  const next = new Set(on ? tokens.filter((t) => t !== option) : [...tokens, option]);
  return options.filter((o) => next.has(o)).join(' ');
}
export const choiceSelected = (current, option) => String(current || '').split(/[\s,/]+/).includes(option);

// Integer inputs (e.g. pax count): blank is allowed, otherwise a whole number within min..max.
export function wholeNumberOk(value, { min, max } = {}) {
  const s = String(value ?? '').trim();
  if (s === '') return true;
  if (!/^[+-]?\d{1,15}$/.test(s)) return false;
  const n = Number(s);
  return (min === undefined || n >= min) && (max === undefined || n <= max);
}

// Checkbox rules such as "Cargo only forces pax to 0": the target fields to force (and lock) or release.
export function forcedValues(field, checked) {
  return Object.entries(field.whenChecked || {}).map(([name, value]) => ({ name, value: checked ? value : '', locked: checked }));
}

// Serial stamp shown on the page: DRAFT until the server issues a number at signing.
export const DRAFT_SERIAL = 'DRAFT';
export const serialStampText = (serial) => serial || DRAFT_SERIAL;

// Multi-stage form helpers (pure; shared by fill, index, and records pages).
export function hasFormStages(def) {
  return Array.isArray(def?.stages) && def.stages.length > 0;
}

export function stageFieldMap(def) {
  const map = new Map();
  if (!hasFormStages(def)) return map;
  for (const [idx, s] of def.stages.entries()) {
    const sections = new Set(Array.isArray(s.sections) ? s.sections : []);
    const explicit = new Set(Array.isArray(s.fields) ? s.fields : []);
    for (const f of def.fields || []) {
      if (explicit.has(f.name) || (f.section !== undefined && sections.has(f.section))) {
        if (!map.has(f.name)) map.set(f.name, idx);
      }
    }
  }
  return map;
}

export function statusPillKind(status) {
  if (status === 'submitted' || status === 'emailed') return 'green';
  if (status === 'void') return 'red';
  return 'amber';
}

export function stageSignerHint(stage, user, allStages = []) {
  if (!stage) return { canSign: false, reason: 'No active stage.' };
  if (Array.isArray(stage.roles) && user?.role && !stage.roles.includes(user.role)) {
    return { canSign: false, reason: `Your role (${user.role}) cannot sign this stage. Required: ${stage.roles.join(', ')}.` };
  }
  if (stage.allowSameSigner === false && user?.id != null) {
    const priorSame = allStages.some((s) => s.index < stage.index && s.signed && s.signed.signerUserId === user.id);
    if (priorSame) {
      return { canSign: false, reason: 'This stage must be signed by a different person than an earlier stage.' };
    }
  }
  return { canSign: true, reason: '' };
}

export function instanceProgressText(inst) {
  if (!inst) return '';
  const total = Number(inst.stageCount || 1);
  const signed = Number(inst.signedCount || 0);
  if (inst.status === 'draft') return `Draft · 0 / ${total} signed`;
  const next = inst.currentStageTitle ? ` — Next: ${inst.currentStageTitle}` : '';
  return `${signed} / ${total} signed${next}`;
}

export function canContinueInstance(user) {
  return ['admin', 'pilot', 'mechanic'].includes(user?.role);
}

export function isUnserializedVoidable(record, { canVoid } = {}) {
  return Boolean(canVoid && record && !record.serial && record.status !== 'void' && record.status !== 'draft');
}
