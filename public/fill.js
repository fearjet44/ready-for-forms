import { authFetch, renderNav, requireAuth } from '/auth.js';
import { SIGNATURE_IMAGE_ACCEPT, drawFittedImage, imageFileToSignaturePng } from '/sig-image.js';
import {
  submitLabel,
  toggleChoice,
  choiceSelected,
  wholeNumberOk,
  forcedValues,
  serialStampText,
} from '/logic.js';

const params = new URLSearchParams(location.search);
const formId = params.get('form');
const $ = (id) => document.getElementById(id);
let cfg = { defaultTo: '' };
let formDef = null;
let lastUrl = null;
const el = (tag, props = {}, ...children) => appendAll(Object.assign(document.createElement(tag), props), ...children);

function appendAll(node, ...children) {
  for (const c of children.flat(Infinity)) if (c != null) node.append(c);
  return node;
}

const signaturePads = new Map();

function applyConfig(config) {
  $('send').textContent = submitLabel(config);
  $('mode').hidden = !(config && config.dryRun !== false);
}

// Safari restores pages from the back/forward cache and keeps old tabs alive; re-read the runtime DRY_RUN
// so the label never shows a stale value after the server's DRY_RUN changes.
const refreshConfig = async () => {
  try {
    const r = await fetch('/api/config', { cache: 'no-store' });
    if (r.ok) applyConfig((cfg = await r.json()));
  } catch {}
};
window.addEventListener('pageshow', (e) => { if (e.persisted) refreshConfig(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshConfig(); });

async function main() {
  const user = await requireAuth();
  if (!user) return;
  renderNav(user);

  let config;
  try {
    const r = await fetch('/api/config', { cache: 'no-store' });
    if (!r.ok) throw new Error();
    config = await r.json();
  } catch {
    return showStatus('err', 'Cannot reach the server – check the connection and try again.');
  }
  applyConfig(config);
  if (config) {
    cfg = config;
    $('to').value = config.defaultTo || '';
  }

  if (!formId) return showStatus('err', 'No form selected.');
  const def = await authFetch(`/api/forms/${encodeURIComponent(formId)}`).then((r) =>
    r.ok ? r.json() : Promise.reject(new Error('Form not found')),
  );
  formDef = def;

  document.title = `${def.title} - Ready 4 Forms`;
  $('title').textContent = def.title;
  if (def.grid) $('main').classList.add('wide');
  if (def.serial) {
    $('serialStamp').hidden = false;
    showSerial(null);
  }
  if (def.signing) {
    $('signHint').hidden = false;
    $('signHint').textContent = 'Creating the PDF signs this page with the Returning signature and issues its serial number. Preview PDF stays a DRAFT.';
    $('signBlock').hidden = false;
    $('intentText').textContent = def.signing.intent || 'I intend to execute this electronic signature.';
    $('pinMissingHint').hidden = Boolean(user.hasPin);
  }

  const form = $('form');
  const gridFields = def.fields.filter((f) => f.grid);
  const sections = def.sections || [{ id: undefined, title: 'Fields' }];

  for (const section of sections) {
    const fields = def.fields.filter((f) => !f.grid && f.section === section.id);
    if (!fields.length) continue;
    form.append(appendAll(el('section', { className: 'card' }), el('h2', { textContent: section.title }), appendAll(el('div', { className: 'fields' }), fields.map(renderField))));
  }
  if (gridFields.length) form.append(renderGrid(def, gridFields));
  for (const f of def.fields) if (f.whenChecked) wireWhenChecked(f);

  $('preview').addEventListener('click', () => run('render'));
  $('send').addEventListener('click', () => run('submit'));
}

let signedSerial = null;
function showSerial(serial) {
  signedSerial = serial;
  $('serialValue').textContent = serialStampText(serial);
  $('serialStamp').classList.toggle('draft', !serial);
  $('serialNote').textContent = serial ? 'issued at signing' : 'issued when signed';
}

const inputNamed = (name) => $('form').querySelector(`[name="${CSS.escape(name)}"]`);

function wireWhenChecked(f) {
  const box = inputNamed(f.name);
  const apply = () => {
    for (const { name, value, locked } of forcedValues(f, box.checked)) {
      const target = inputNamed(name);
      if (!target) continue;
      if (locked || target.disabled) target.value = value;
      target.disabled = locked;
      target.classList.remove('invalid');
    }
  };
  box.addEventListener('change', apply);
}

/** Circled printed options as toggle buttons; the value lives in a hidden input for collectValues. */
function renderChoice(f, { compact = false } = {}) {
  const hidden = el('input', { type: 'hidden', name: f.name, value: '' });
  const values = f.options.map((o) => o.value);
  const group = el('div', { className: `choice${compact ? ' compact' : ''}`, role: f.multiple ? 'group' : 'radiogroup', ariaLabel: f.label });
  const buttons = f.options.map((o) =>
    el('button', { type: 'button', className: 'opt', textContent: o.label || o.value, role: f.multiple ? 'checkbox' : 'radio', ariaChecked: 'false' }),
  );
  const sync = () => buttons.forEach((b, i) => b.setAttribute('aria-checked', String(choiceSelected(hidden.value, values[i]))));
  buttons.forEach((b, i) =>
    b.addEventListener('click', () => {
      hidden.value = toggleChoice(hidden.value, values[i], { multiple: Boolean(f.multiple), options: values });
      sync();
    }),
  );
  return appendAll(group, hidden, buttons);
}

function integerInput(f, props = {}) {
  const input = el('input', { type: 'text', inputMode: 'numeric', pattern: '[0-9]*', name: f.name, autocomplete: 'off', ...props });
  input.addEventListener('input', () => input.classList.toggle('invalid', !wholeNumberOk(input.value, f)));
  return input;
}

function renderField(f) {
  const id = `f_${f.name}`;
  const label = el('label', { htmlFor: id }, f.label, f.required ? el('span', { className: 'req', textContent: ' *' }) : null);
  const wrap = el('div', { className: `field${f.widget === 'multiline' || f.widget === 'signature' ? ' full' : ''}` });

  if (f.widget === 'checkbox') {
    const input = el('input', { type: 'checkbox', id, name: f.name });
    return appendAll(wrap, el('label', { className: 'check' }, input, el('span', { textContent: f.label })));
  }
  if (f.widget === 'signature') return appendAll(wrap, label, signaturePad(f, id));
  if (f.widget === 'multiline') return appendAll(wrap, label, el('textarea', { id, name: f.name }));
  if (f.widget === 'select') {
    const opts = f.options.map((o) => (typeof o === 'object' ? o : { value: o, label: o }));
    return appendAll(wrap, label, appendAll(el('select', { id, name: f.name }), opts.map((o) => el('option', { value: o.value, textContent: o.label || o.value || '—' }))));
  }
  if (f.widget === 'radio') {
    return appendAll(
      wrap,
      label,
      f.options.map((o) => el('label', { className: 'check' }, el('input', { type: 'radio', name: f.name, value: o.value }), el('span', { textContent: o.label || o.value }))),
    );
  }

  if (f.widget === 'choice') return appendAll(wrap, label, renderChoice(f));
  if (f.widget === 'integer') return appendAll(wrap, label, integerInput(f, { id }));

  const input = el('input', { type: f.widget === 'date' ? 'date' : 'text', id, name: f.name, autocomplete: 'off' });
  return appendAll(wrap, label, input);
}

function renderGrid(def, fields) {
  const byKey = new Map(fields.map((f) => [`${f.grid.row}:${f.grid.leg}`, f]));
  const legs = def.grid.legs;
  const head = appendAll(el('tr'), el('th', { textContent: '' }), Array.from({ length: legs }, (_, i) => el('th', { textContent: `Leg ${i + 1}` })));
  const body = el('tbody');
  let lastSection;
  for (const row of def.grid.rows) {
    if (row.section !== lastSection) {
      const title = def.sections.find((s) => s.id === row.section)?.title || row.section;
      body.append(appendAll(el('tr', { className: 'section' }), el('th', { colSpan: legs + 1, textContent: title })));
      lastSection = row.section;
    }
    const tr = appendAll(el('tr'), el('th', { scope: 'row', textContent: row.label }));
    for (let leg = 1; leg <= legs; leg++) {
      const f = byKey.get(`${row.row}:${leg}`);
      let cell;
      if (f.widget === 'choice') cell = renderChoice(f, { compact: true });
      else if (f.widget === 'integer') cell = integerInput(f, { ariaLabel: f.label });
      else if (f.widget === 'checkbox') {
        cell = el('label', { className: 'cell-check' }, el('input', { type: 'checkbox', name: f.name, ariaLabel: f.label }));
      } else cell = el('input', { type: 'text', name: f.name, autocomplete: 'off', ariaLabel: f.label });
      tr.append(appendAll(el('td'), cell));
    }
    body.append(tr);
  }
  return appendAll(
    el('section', { className: 'card' }),
    el('h2', { textContent: 'Legs' }),
    appendAll(el('div', { className: 'grid-wrap' }), appendAll(el('table', { className: 'legs' }), appendAll(el('thead'), head), body)),
  );
}

function signaturePad(f, id) {
  const canvas = el('canvas', { id, className: 'sigpad' });
  const ctx = canvas.getContext('2d');
  let drawing = false;
  let dirty = false;
  let uploadedPng = '';

  const resize = () => {
    const ratio = window.devicePixelRatio || 1;
    const { width, height } = canvas.getBoundingClientRect();
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#0b1a5c';
    dirty = Boolean(uploadedPng);
    if (uploadedPng) {
      const img = new Image();
      img.onload = () => drawFittedImage(ctx, img, width, height);
      img.src = uploadedPng;
    }
  };
  const pos = (e) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (uploadedPng) uploadedPng = '';
    drawing = true;
    canvas.setPointerCapture(e.pointerId);
    ctx.beginPath();
    ctx.moveTo(...pos(e));
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    ctx.lineTo(...pos(e));
    ctx.stroke();
    dirty = true;
  });
  const end = () => (drawing = false);
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  requestAnimationFrame(resize);

  const fileInput = el('input', { type: 'file', accept: SIGNATURE_IMAGE_ACCEPT, hidden: true });
  const upload = el('button', { type: 'button', className: 'link', textContent: 'Upload image' });
  const clear = el('button', { type: 'button', className: 'link', textContent: 'Clear' });
  upload.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    try {
      uploadedPng = await imageFileToSignaturePng(file);
      dirty = true;
      resize();
      showStatus(null);
    } catch (err) {
      showStatus('err', err.message);
    }
  });
  clear.addEventListener('click', () => {
    uploadedPng = '';
    fileInput.value = '';
    resize();
  });
  signaturePads.set(f.name, () => uploadedPng || (dirty ? canvas.toDataURL('image/png') : ''));
  return appendAll(
    el('div'),
    canvas,
    fileInput,
    appendAll(
      el('div', { className: 'sig-actions' }),
      el('span', { textContent: 'Sign with finger, Apple Pencil, or image file' }),
      appendAll(el('span', { className: 'sig-btns' }), upload, clear),
    ),
  );
}

function collectValues() {
  const values = {};
  for (const input of $('form').querySelectorAll('input, textarea, select')) {
    if (input.type === 'checkbox') values[input.name] = input.checked;
    else if (input.type === 'radio') {
      if (input.checked) values[input.name] = input.value;
    } else if (input.value.trim()) values[input.name] = input.value;
  }
  for (const [name, get] of signaturePads) {
    const v = get();
    if (v) values[name] = v;
  }
  return values;
}

async function run(action) {
  const buttons = [$('preview'), $('send')];
  buttons.forEach((b) => (b.disabled = true));
  showStatus(null);
  try {
    const body = { values: collectValues() };
    if (action === 'submit') {
      body.to = $('to').value;
      if (formDef?.signing) {
        if (formDef.signing.intent && !$('intentConfirm').checked) {
          throw new Error('Confirm the signature intent statement before signing.');
        }
        const pin = $('signPin').value.trim();
        if (formDef.signing.requirePin && !pin) {
          throw new Error('Enter your signing PIN.');
        }
        body.intentConfirmed = Boolean($('intentConfirm').checked);
        if (pin) body.pin = pin;
      }
    }
    const res = await authFetch(`/api/forms/${encodeURIComponent(formId)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 429) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || 'Too many submissions');
    }
    if (action === 'render') {
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      window.open(url, '_blank');
      return showStatus('ok', 'Preview opened in a new tab.');
    }
    const j = await res.json();
    if (j.pdfBase64) {
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      const bin = Uint8Array.from(atob(j.pdfBase64), (ch) => ch.charCodeAt(0));
      lastUrl = URL.createObjectURL(new Blob([bin], { type: 'application/pdf' }));
      $('dl').href = lastUrl;
      $('dl').download = j.filename;
      $('dl').hidden = false;
    }
    if (j.serial) showSerial(j.serial);
    if (!res.ok) throw new Error(j.error || `Request failed (${res.status})`);
    const signed = j.serial ? `Signed – serial ${j.serial}. Reload the page to start a new one.\n` : '';
    showStatus(
      'ok',
      signed +
      (j.dryRun
        ? `DRY RUN – nothing sent. Would email: ${(j.wouldEmail || []).join(', ') || '(none)'}\nSubject: ${j.subject}`
        : j.emailed && j.emailed.length
          ? `Sent to ${j.emailed.join(', ')}\nSubject: ${j.subject}`
          : 'PDF ready – not emailed (no address). Download it below.'),
    );
  } catch (err) {
    showStatus('err', err.message);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
    if (action === 'submit' && $('signPin')) $('signPin').value = '';
    // A signed page has its number; signing again would issue a second one.
    if (signedSerial) $('send').disabled = true;
  }
}

function showStatus(kind, text = '') {
  const s = $('status');
  s.className = `status${kind ? ` show ${kind}` : ''}`;
  s.textContent = text;
}

main().catch((err) => showStatus('err', err.message));
