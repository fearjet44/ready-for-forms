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
