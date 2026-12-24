import { authFetch, renderNav, requireAuth } from '/auth.js';
import { FLIGHT_FIELDS, PERSON_TEXT_FIELDS, needsNextConfirm, flightHasContent, submitLabel } from '/logic.js';
const SUBMIT_URL = '/api/forms/cdc-attachment-a/submit';
const $ = (id) => document.getElementById(id);
const today = () => new Date().toLocaleDateString('en-CA');
let cfg = { defaultTo: '' }, submitted = false;

(async () => {
  const user = await requireAuth();
  if (!user) return;
  renderNav(user);
  try {
    const r = await fetch('/api/config', { cache: 'no-store' });
    if (r.ok) {
      cfg = await r.json();
      if (cfg.defaultTo) $('to').value = cfg.defaultTo;
      if ($('mode')) $('mode').hidden = !(cfg && cfg.dryRun !== false);
    }
  } catch {
    // Config fetch is best-effort; the submit label falls back to its default.
  }
  $('submit').textContent = submitLabel(cfg);
})();
// Safari restores pages from the back/forward cache and keeps old tabs alive; re-read the runtime DRY_RUN
// so the label never shows a stale value after the server's DRY_RUN changes.
const refreshLabel = async () => { try { const r = await fetch('/api/config', { cache: 'no-store' }); if (r.ok) { cfg = await r.json(); $('submit').textContent = submitLabel(cfg); if ($('mode')) $('mode').hidden = !(cfg && cfg.dryRun !== false); } } catch { /* Config refresh is best-effort; the label keeps its last value. */ } };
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
  const body = { to: $('to').value, values };
  $('submit').disabled = true; m.className = ''; m.textContent = 'Working…';
  try {
    const r = await authFetch(SUBMIT_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json();
    if (r.status === 429 && j.throttled) { m.className = 'err'; m.textContent = j.error || 'Too many attempts – try again later.'; return; }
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
  } catch (err) { if (!err.authRequired) { m.className = 'err'; m.textContent = 'Network error – try again.'; } } finally { $('submit').disabled = false; }
};
