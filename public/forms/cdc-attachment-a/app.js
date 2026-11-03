import { UNLOCK_KEY, FLIGHT_FIELDS, PERSON_TEXT_FIELDS, gateDecision, unlockOutcome, needsNextConfirm, flightHasContent, submitLabel } from '/logic.js';
const SUBMIT_URL = '/api/forms/cdc-attachment-a/submit';
const $ = (id) => document.getElementById(id);
const today = () => new Date().toLocaleDateString('en-CA');
let cfg = { defaultTo: '' }, unlockToken = '', submitted = false;
const store = { get: () => { try { return sessionStorage.getItem(UNLOCK_KEY); } catch { return null; } }, set: (v) => { try { sessionStorage.setItem(UNLOCK_KEY, v); } catch {} }, del: () => { try { sessionStorage.removeItem(UNLOCK_KEY); } catch {} } };

// ---------- Access-code overlay (blocking modal, fail-closed) ----------
let lastFocus = null;
function showGate(msg = '') {
  lastFocus = document.activeElement; $('app').inert = true; $('app').setAttribute('aria-hidden', 'true');
  document.body.classList.add('locked'); $('gate').hidden = false; $('gateMsg').textContent = msg; $('accessCode').value = '';
  setTimeout(() => $('accessCode').focus(), 0);
}
function openApp() {
  $('gate').hidden = true; document.body.classList.remove('locked'); $('app').inert = false; $('app').removeAttribute('aria-hidden');
  (lastFocus && lastFocus !== document.body && document.contains(lastFocus) ? lastFocus : $('printedName')).focus({ preventScroll: true });
}
$('gate').addEventListener('keydown', (e) => { // focus trap
  if (e.key !== 'Tab') return; const f = [$('accessCode'), $('gateBtn')]; const i = f.indexOf(document.activeElement);
  e.preventDefault(); f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length].focus();
});
$('gate').addEventListener('touchmove', (e) => { if (!e.target.closest('.card')) e.preventDefault(); }, { passive: false });
$('gateForm').onsubmit = async (e) => {
  e.preventDefault(); const code = $('accessCode').value; if (!code) { $('gateMsg').textContent = 'Enter the access code.'; $('accessCode').focus(); return; }
  $('gateBtn').disabled = true;
  let out;
  try { const r = await fetch('/api/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessCode: code }) }); out = unlockOutcome(r.status, await r.json().catch(() => null)); }
  catch { out = unlockOutcome(0); }
  $('gateBtn').disabled = false;
  if (out.ok) { unlockToken = out.token; store.set(out.token || '1'); openApp(); }
  else { $('accessCode').value = ''; $('gateMsg').textContent = out.msg; $('accessCode').focus(); }
};
(async () => {
  let config, error = false;
  try { const r = await fetch('/api/config', { cache: 'no-store' }); if (!r.ok) throw new Error(); config = await r.json(); } catch { error = true; }
  if (config) { cfg = config; if (config.defaultTo) $('to').value = config.defaultTo; }
  $('submit').textContent = submitLabel(config);
  const stored = store.get(); unlockToken = stored && stored !== '1' ? stored : '';
  if (gateDecision({ config, error, stored }) === 'open') openApp();
  else showGate(error ? 'Cannot reach the server – check the connection and try again.' : '');
})();
// Safari restores pages from the back/forward cache and keeps old tabs alive; re-read the runtime DRY_RUN
// so the label never shows a stale value after the server's DRY_RUN changes.
const refreshLabel = async () => { try { const r = await fetch('/api/config', { cache: 'no-store' }); if (r.ok) { cfg = await r.json(); $('submit').textContent = submitLabel(cfg); } } catch {} };
window.addEventListener('pageshow', (e) => { if (e.persisted) refreshLabel(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshLabel(); });

// ---------- Form ----------
$('signDate').value = today();
const EMAIL = /^[^\s@,;<>"]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const emails = () => $('to').value.split(/[,;\s]+/).filter(Boolean);
const sync = () => { $('printedName2').value = $('printedName').value; }; $('printedName').addEventListener('input', sync);
const opt = () => (document.querySelector('input[name=option]:checked') || {}).value;
const grow = () => { $('behalfOf').style.width = Math.max(10, Math.min(40, $('behalfOf').value.length + 2)) + 'ch'; };
$('behalfOf').addEventListener('focus', () => { $('optBehalf').checked = true; });
$('behalfOf').addEventListener('input', grow); grow();
const c = $('sig'), ctx = c.getContext('2d'); let drawing = false, inked = false;
function size() { const r = c.getBoundingClientRect(), d = window.devicePixelRatio || 1; c.width = r.width * d; c.height = r.height * d; ctx.setTransform(d, 0, 0, d, 0, 0); ctx.lineWidth = 2.5; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#000'; inked = false; }
size(); window.addEventListener('orientationchange', () => setTimeout(size, 300));
const pt = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
c.addEventListener('pointerdown', (e) => { drawing = true; c.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.moveTo(...pt(e)); e.preventDefault(); });
c.addEventListener('pointermove', (e) => { if (!drawing) return; ctx.lineTo(...pt(e)); ctx.stroke(); inked = true; submitted = false; e.preventDefault(); });
['pointerup', 'pointercancel'].forEach((t) => c.addEventListener(t, () => (drawing = false)));
const clearSig = () => { ctx.clearRect(0, 0, c.width, c.height); inked = false; };
$('clear').onclick = clearSig;

// "Next person": clears per-person fields, keeps flight fields and the session unlock.
let lastUrl;
function nextPerson() {
  if (needsNextConfirm({ inked, submitted }) && !confirm('Clear this unsent signature and start the next person?')) return;
  for (const k of PERSON_TEXT_FIELDS) $(k).value = '';
  document.querySelectorAll('input[name=option]').forEach((x) => (x.checked = false));
  $('affirm').checked = false; clearSig(); submitted = false; grow(); sync();
  $('signDate').value = today(); $('to').value = cfg.defaultTo || '';
  $('msg').textContent = ''; $('msg').className = ''; $('dl').hidden = true; $('nextAfter').hidden = true;
  if (lastUrl) { URL.revokeObjectURL(lastUrl); lastUrl = null; }
  window.scrollTo({ top: 0 }); $('printedName').focus({ preventScroll: true });
}
$('nextTop').onclick = nextPerson; $('nextAfter').onclick = nextPerson;

// Flight-section "Clear": only flight-level fields.
$('flightClear').addEventListener('click', (e) => {
  e.preventDefault(); e.stopPropagation(); // don't toggle the <details>
  const vals = Object.fromEntries(FLIGHT_FIELDS.map((k) => [k, $(k).value]));
  if (flightHasContent(vals) && !confirm('Clear the flight details (tail, flight date, airports)?')) return;
  for (const k of FLIGHT_FIELDS) $(k).value = '';
  $('flight').open = true; $('tail').focus();
});

$('f').onsubmit = async (e) => {
  e.preventDefault(); const m = $('msg'); m.className = 'err';
  if (emails().some((x) => !EMAIL.test(x))) { m.textContent = 'Check the Email to address(es).'; return; }
  if (!opt()) { m.textContent = 'Check exactly one option.'; return; }
  if (!inked) { m.textContent = 'Please sign.'; return; }
  const values = { option: opt(), affirm: $('affirm').checked, signature: c.toDataURL('image/png') };
  for (const k of [...FLIGHT_FIELDS, 'role', 'printedName', 'behalfOf', 'signDate']) values[k] = $(k).value;
  const body = { unlockToken, to: $('to').value, values };
  $('submit').disabled = true; m.className = ''; m.textContent = 'Working…';
  try {
    const r = await fetch(SUBMIT_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json();
    if (r.status === 401 || (r.status === 429 && j.throttled)) { store.del(); m.textContent = ''; showGate(unlockOutcome(r.status).msg); return; }
    if (j.pdfBase64) {
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      const bin = Uint8Array.from(atob(j.pdfBase64), (ch) => ch.charCodeAt(0));
      lastUrl = URL.createObjectURL(new Blob([bin], { type: 'application/pdf' }));
      $('dl').href = lastUrl; $('dl').download = j.filename; $('dl').hidden = false;
    }
    if (r.ok) {
      submitted = true; m.className = 'ok';
      m.textContent = j.dryRun ? `DRY RUN – nothing sent. Would email: ${(j.wouldEmail || []).join(', ') || '(none)'}\nSubject: ${j.subject}`
        : (j.emailed && j.emailed.length ? `Sent to ${j.emailed.join(', ')}\nSubject: ${j.subject}` : 'PDF ready – not emailed (no address). Download it below.');
      $('nextAfter').hidden = false; $('nextAfter').scrollIntoView({ block: 'center' });
    } else { m.className = 'err'; m.textContent = j.error || 'Error'; }
  } catch { m.className = 'err'; m.textContent = 'Network error – try again.'; } finally { $('submit').disabled = false; }
};
