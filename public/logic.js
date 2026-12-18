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
export const SUBMIT_LABEL_LIVE_LOCAL = 'Create PDF';
export const SUBMIT_LABEL_DRY = 'Create PDF (dry run)';
export const submitLabel = (config, { hasRecipients = true } = {}) => {
  if (!config || config.dryRun !== false) return SUBMIT_LABEL_DRY;
  return hasRecipients ? SUBMIT_LABEL_LIVE : SUBMIT_LABEL_LIVE_LOCAL;
};

const RECIPIENT_EMAIL_RE = /^[^\s@,;<>"]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** Client-side check matching server `validateRecipients` (blank allowed; max 5 comma/space-separated addresses). */
export function validateRecipientList(raw, { max = 5 } = {}) {
  const list = String(raw ?? '')
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (list.length > max) {
    return { ok: false, to: list, message: `Enter at most ${max} email addresses.` };
  }
  const invalid = list.filter((x) => !RECIPIENT_EMAIL_RE.test(x) || x.length > 254);
  if (invalid.length) {
    return {
      ok: false,
      to: list,
      message: `Invalid email address: ${invalid[0]}. Use comma-separated addresses like name@example.com, or leave blank to only download.`,
    };
  }
  return { ok: true, to: list, message: '' };
}

/** Neutral labels for /fill.html, honoring optional form-defined overrides. */
export function fillPageLabels(def) {
  const customKicker = typeof def?.kicker === 'string' && def.kicker.trim() ? def.kicker.trim() : '';
  const category = typeof def?.category === 'string' && def.category.trim() ? def.category.trim() : '';
  const serialized = Boolean(def?.serial && def.serial.mode !== 'none');
  const kicker = customKicker || category || (serialized ? 'Serialized Form' : 'Form');

  const customSendKicker = typeof def?.sendKicker === 'string' && def.sendKicker.trim() ? def.sendKicker.trim() : '';
  const sendKicker = customSendKicker || (def?.signing ? 'Electronic Signature & Delivery' : 'Review & Submit');

  const customSendHeading = typeof def?.sendHeading === 'string' && def.sendHeading.trim() ? def.sendHeading.trim() : '';
  const sendHeading = customSendHeading || (def?.signing ? 'Sign & finish' : 'Finish & send');
  return { kicker, sendKicker, sendHeading };
}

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

// Multi-stage & draftable/linked form helpers (pure; shared by fill, index, and records pages).
export function hasFormStages(def) {
  return Array.isArray(def?.stages) && def.stages.length > 0;
}

export function isDraftableForm(def) {
  return hasFormStages(def) || def?.drafts === true || Boolean(def?.link);
}

export function isLinkedChildForm(def) {
  return Boolean(def?.link && typeof def.link === 'object');
}

export function serialNoteText({ serial, inherited = false, signed = false } = {}) {
  if (!serial) return 'issued when signed';
  if (inherited && !signed) return 'shared with linked form';
  return 'issued at signing';
}

export function linkedRecordSummary(item) {
  if (!item) return '';
  const parts = [`${item.formTitle || item.formId} #${item.id}`];
  if (item.tail) parts.push(item.tail);
  parts.push(item.serial || 'DRAFT');
  parts.push(item.status);
  return parts.join(' · ');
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

export function isRecordSigned(record) {
  return Boolean(record && record.signerName && record.signedAt);
}

export function displayRecordStatus(recordOrStatus) {
  const isObj = recordOrStatus && typeof recordOrStatus === 'object';
  const status = isObj ? recordOrStatus.status : recordOrStatus;
  const signed = isObj ? isRecordSigned(recordOrStatus) : false;
  if (status === 'submitted') return signed ? 'Signed' : 'Submitted';
  if (status === 'emailed') return signed ? 'Signed & emailed' : 'Emailed';
  if (status === 'in_progress') return 'In progress';
  if (status === 'draft') return 'Draft';
  if (status === 'void') return 'Void';
  return String(status || '—');
}

export function stageSignerHint(stage, user, allStages = [], { soloNoRoles = false, roleLabels = null } = {}) {
  if (!stage) return { canSign: false, reason: 'No active stage.' };
  if (!soloNoRoles) {
    if (Array.isArray(stage.roles)) {
      if (user?.role && !stage.roles.includes(user.role)) {
        const userLabel = roleLabels?.[user.role] || user.role;
        const requiredLabels = stage.roles.map((r) => roleLabels?.[r] || r);
        return { canSign: false, reason: `Your role (${userLabel}) cannot sign this stage. Required: ${requiredLabels.join(', ')}.` };
      }
    } else if (stage.roles === null && !canContinueInstance(user, { soloNoRoles })) {
      const userLabel = roleLabels?.[user?.role] || user?.role || 'viewer';
      return { canSign: false, reason: `Your role (${userLabel}) cannot sign this stage.` };
    }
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

export function canContinueInstance(user, { soloNoRoles = false } = {}) {
  if (soloNoRoles) return Boolean(user);
  if (typeof user?.canSign === 'boolean') return user.canSign;
  return Boolean(user?.role && user.role !== 'viewer');
}

export function isUnserializedVoidable(record, { canVoid } = {}) {
  return Boolean(canVoid && record && !record.serial && record.status !== 'void' && record.status !== 'draft');
}

export function matchesSkipCondition(skipIf, values, fields = []) {
  if (!skipIf || typeof skipIf !== 'object') return false;
  const { field, equals } = skipIf;
  const f = Array.isArray(fields) ? fields.find((x) => x.name === field) : null;
  const raw = values ? values[field] : undefined;
  if (f?.widget === 'checkbox' || typeof equals === 'boolean') return (raw === true) === equals;
  if (typeof equals === 'number') {
    if (raw === undefined || raw === null || raw === '') return false;
    return Number(raw) === equals;
  }
  return String(raw ?? '') === equals;
}

export function isElectiveSkipActive(stage, values, fields = []) {
  if (!stage?.skipIf) return false;
  const ownsTrigger =
    stage.skipMode === 'elective' || (stage.skipMode == null && Array.isArray(stage.fields) && stage.fields.includes(stage.skipIf.field));
  return Boolean(ownsTrigger && matchesSkipCondition(stage.skipIf, values, fields));
}

function ruleScalarMatch(actual, expected, isCheckbox) {
  if (isCheckbox || typeof expected === 'boolean') return (actual === true) === expected;
  if (typeof expected === 'number') {
    if (actual === '' || actual === undefined || actual === null) return false;
    return Number(actual) === expected;
  }
  return String(actual ?? '') === expected;
}

function ruleWhenMatches(when, values, byName) {
  if (!when) return true;
  const fieldDef = byName.get(when.field);
  const isCheckbox = fieldDef?.widget === 'checkbox';
  const raw = values ? values[when.field] : undefined;
  const actual = isCheckbox ? raw === true : (raw === undefined || raw === null ? '' : raw);
  if ('equals' in when) return ruleScalarMatch(actual, when.equals, isCheckbox);
  if ('notEquals' in when) return !ruleScalarMatch(actual, when.notEquals, isCheckbox);
  if ('in' in when) return when.in.some((item) => ruleScalarMatch(actual, item, isCheckbox));
  return false;
}

function ruleFieldPresent(fieldDef, values, name) {
  const raw = values ? values[name] : undefined;
  if (fieldDef?.widget === 'checkbox') return raw === true;
  return raw !== undefined && raw !== null && String(raw).trim() !== '';
}

function evalClientRule(rule, values, byName) {
  if (rule.when && !ruleWhenMatches(rule.when, values, byName)) return [];
  const present = rule.fields.filter((name) => ruleFieldPresent(byName.get(name), values, name));
  if (rule.type === 'exactlyOne') {
    return present.length !== 1 ? [rule.message || `Choose exactly one of: ${rule.fields.join(', ')}`] : [];
  }
  if (rule.type === 'atMostOne') {
    return present.length > 1 ? [rule.message || `Choose at most one of: ${rule.fields.join(', ')}`] : [];
  }
  if (rule.type === 'requiredWhen') {
    const missing = rule.fields.filter((name) => !present.includes(name));
    if (!missing.length) return [];
    return rule.message ? [rule.message] : missing.map((name) => `${name} is required`);
  }
  if (rule.type === 'forbiddenWhen') {
    if (!present.length) return [];
    return rule.message ? [rule.message] : present.map((name) => `${name} is not allowed`);
  }
  return [];
}

/** Client-side mirror of `src/forms/rules.js` `evaluateRules`. */
export function evaluateFormRules(def, values) {
  if (!Array.isArray(def?.rules) || !def.rules.length) return [];
  const byName = new Map((def.fields || []).map((f) => [f.name, f]));
  const errors = [];
  for (const r of def.rules) errors.push(...evalClientRule(r, values, byName));
  return errors;
}

/** Client-side mirror of `src/forms/rules.js` `evaluateStageRules`. */
export function evaluateStageFormRules(def, stageIndex, allValues) {
  if (!Array.isArray(def?.rules) || !def.rules.length) return [];
  const map = stageFieldMap(def);
  const byName = new Map((def.fields || []).map((f) => [f.name, f]));
  const errors = [];
  for (const r of def.rules) {
    if (map.get(r.fields[0]) !== stageIndex) continue;
    errors.push(...evalClientRule(r, allValues, byName));
  }
  return errors;
}

/**
 * Display-only overdue banner check for open MX-101 records: reads stored `deferralExpires`
 * (`MM/DD/YYYY 2359Z` or `MM/DD/YYYY 2359 L`), returning an overdue message or `''`.
 */
export function melOverdueBannerText(data = {}, settings = {}, now = new Date()) {
  if (!data || data.notDeferred === true || data.rieUsed === true || !data.deferralExpires) return '';
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+2359(?:\s*(Z|L))?$/i.exec(String(data.deferralExpires).trim());
  if (!m) return '';
  const expYear = Number(m[3]);
  const expMonth = Number(m[1]);
  const expDay = Number(m[2]);
  const basis = (m[4] || 'Z').toUpperCase() === 'L' ? 'local' : 'utc';
  const dt = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(dt.getTime())) return '';

  let curYear = dt.getUTCFullYear();
  let curMonth = dt.getUTCMonth() + 1;
  let curDay = dt.getUTCDate();
  if (basis === 'local') {
    const tz = settings?.melTimeZone || undefined;
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        ...(tz ? { timeZone: tz } : {}),
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(dt);
      const get = (t) => Number(parts.find((p) => p.type === t)?.value);
      curYear = get('year');
      curMonth = get('month');
      curDay = get('day');
    } catch {
      curYear = dt.getFullYear();
      curMonth = dt.getMonth() + 1;
      curDay = dt.getDate();
    }
  }
  const overdue =
    curYear > expYear ||
    (curYear === expYear && curMonth > expMonth) ||
    (curYear === expYear && curMonth === expMonth && curDay > expDay);
  if (!overdue) return '';
  return `MEL deferral overdue — repair interval expired ${data.deferralExpires}. Return to Service cannot be signed unless a Repair Interval Extension (RIE) applies.`;
}

/** Keep the Batch Signing home card link as a distinct action label that never duplicates the heading. */
export function formatBatchCardLinkTitle({ batchTitle = '', defaultLinkTitle = 'Open batch queue' } = {}) {
  const heading = String(batchTitle || '').trim();
  const fallback = String(defaultLinkTitle || 'Open batch queue').trim() || 'Open batch queue';
  if (heading && heading.toLowerCase() === fallback.toLowerCase()) {
    return 'Open workspace queue';
  }
  return fallback;
}

const PADES_INTRODUCED_AT_MS = Date.parse('2026-12-17T00:00:00Z');

/** True when an uncertified PDF should be labeled as legacy (pre-0.8.0 or server has signing enabled). */
export function isLegacyUncertifiedPdf({ signedAt = null, pdfSigningEnabled = null } = {}) {
  if (signedAt != null && signedAt !== '') {
    const ts = Date.parse(String(signedAt));
    if (Number.isFinite(ts) && ts < PADES_INTRODUCED_AT_MS) return true;
  }
  if (pdfSigningEnabled === false) return false;
  return true;
}

/** Status pill label and color for `/records/` Certificate of Trust verification. */
export function formatCertificationBadge(cert, { signedAt = null, pdfSigningEnabled = null } = {}) {
  if (!cert || !cert.certified) {
    return {
      text: isLegacyUncertifiedPdf({ signedAt, pdfSigningEnabled })
        ? 'Uncertified (Legacy PDF)'
        : 'Uncertified (PDF signing not enabled)',
      kind: '',
    };
  }
  if (cert.valid) {
    return {
      text: cert.hasLtvDss ? 'PAdES Valid (LTV)' : cert.hasTimestamp ? 'PAdES Valid (TSA)' : 'PAdES Certified Valid',
      kind: 'green',
    };
  }
  return { text: 'PAdES Signature Invalid', kind: 'red' };
}

/** Human-readable summary line for `/records/` Certificate of Trust verification. */
export function formatCertificationSummary(cert, { signedAt = null, pdfSigningEnabled = null } = {}) {
  if (!cert || !cert.certified) {
    return isLegacyUncertifiedPdf({ signedAt, pdfSigningEnabled })
      ? 'Uncertified (legacy PDF)'
      : 'Uncertified (PDF signing not enabled)';
  }
  if (!cert.valid) return `Invalid (${cert.error || 'tampered or broken signature'})`;
  const parts = ['Certified Valid'];
  if (cert.docMdpPermission === 1) parts.push('DocMDP: no changes allowed');
  if (cert.signerName) parts.push(`Signer: ${cert.signerName}`);
  if (cert.reason) parts.push(`Reason: ${cert.reason}`);
  if (cert.hasTimestamp && cert.hasLtvDss) parts.push('TSA + LTV');
  else if (cert.hasTimestamp) parts.push('TSA timestamped');
  else if (cert.hasLtvDss) parts.push('LTV DSS embedded');
  return parts.join(' • ');
}
