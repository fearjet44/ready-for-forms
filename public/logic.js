// Pure UI logic shared by the browser (app.js) and node tests. No DOM access here.
export const UNLOCK_KEY = 'cdc-att-unlocked';
// Flight-level fields: kept by "Next person", cleared only by the flight-section "Clear".
export const FLIGHT_FIELDS = ['tail', 'date', 'depAirport', 'arrAirport'];
// Per-person fields: cleared by "Next person", never by flight "Clear".
export const PERSON_TEXT_FIELDS = ['printedName', 'behalfOf', 'role'];
export const PERSON_OTHER = ['option (Traveler / On behalf of)', 'affirm (truthfulness)', 'signature canvas', 'signDate → today', 'to → DEFAULT_TO_EMAIL', 'messages + Download PDF link'];
// Decide whether the form may be shown. Fail closed: any error or unknown config keeps the overlay up.
export function gateDecision({ config, error, stored }) {
  if (error || !config || typeof config.accessCodeRequired !== 'boolean') return 'overlay';
  if (!config.accessCodeRequired) return 'open';
  return stored ? 'open' : 'overlay';
}
// Map an /api/unlock response to UI outcome.
export function unlockOutcome(status, body) {
  if (status === 200 && body && body.ok) return { ok: true, token: body.unlockToken || '' };
  if (status === 429) return { ok: false, msg: 'Too many attempts – try again later.' };
  if (status === 401) return { ok: false, msg: 'Incorrect access code' };
  return { ok: false, msg: 'Could not check the code – try again.' };
}
export const needsNextConfirm = ({ inked, submitted }) => Boolean(inked && !submitted);
export const flightHasContent = (values) => FLIGHT_FIELDS.some((k) => String(values[k] || '').trim() !== '');
// Submit button label from the server's runtime /api/config. Unknown/missing config => dry-run label (fail safe).
export const SUBMIT_LABEL_LIVE = 'Create PDF & send';
export const SUBMIT_LABEL_DRY = 'Create PDF (dry run)';
export const submitLabel = (config) => (config && config.dryRun === false ? SUBMIT_LABEL_LIVE : SUBMIT_LABEL_DRY);
