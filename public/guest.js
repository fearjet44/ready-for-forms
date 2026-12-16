import { evaluateFormFormulas } from '/formulas.js';
import {
  describeGuestTerminalState,
  extractGuestToken,
  validateGuestSignSubmission,
} from '/guest-logic.js';
import {
  choiceSelected,
  forcedValues,
  toggleChoice,
  wholeNumberOk,
} from '/logic.js';
import { SIGNATURE_IMAGE_ACCEPT, drawFittedImage, imageFileToSignaturePng } from '/sig-image.js';
import { applyHeaderBranding } from '/nav.js';
import { mountThemeToggle } from '/theme.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => appendAll(Object.assign(document.createElement(tag), props), ...children);

function appendAll(node, ...children) {
  for (const c of children.flat(Infinity)) if (c != null) node.append(c);
  return node;
}

const token = extractGuestToken(location.pathname);
let sessionData = null;
let formDef = null;
let lockedSet = new Set();
let lastPdfBlobUrl = null;
const signaturePads = new Map();

function setStatus(node, kind, text) {
  if (!node) return;
  node.className = `status${kind ? ` show ${kind}` : ''}`;
  if (kind === 'err') node.setAttribute('role', 'alert');
  else if (kind === 'ok') node.setAttribute('role', 'status');
  node.textContent = text || '';
}

function showTerminal(status, body) {
  const info = describeGuestTerminalState(status, body);
  $('guestLoadingCard').hidden = true;
  $('guestActiveWrap').hidden = true;
  $('guestCompleteCard').hidden = true;
  $('guestTerminalBadge').textContent = info.badge;
  $('guestTerminalBadge').className = info.badgeClass;
  $('guestTerminalTitle').textContent = info.title;
  $('guestTerminalMessage').textContent = info.message;
  $('guestTerminalCard').hidden = false;
}

const inputNamed = (name) => $('guestFieldsForm').querySelector(`[name="${CSS.escape(name)}"]`);

function renderChoice(f, { compact = false, value = '', disabled = false } = {}) {
  const hidden = el('input', { type: 'hidden', name: f.name, value: value || '', disabled });
  const values = f.options.map((o) => o.value);
  const group = el('div', {
    className: `choice${compact ? ' compact' : ''}`,
    role: f.multiple ? 'group' : 'radiogroup',
    ariaLabel: f.label,
  });
  const buttons = f.options.map((o) =>
    el('button', {
      type: 'button',
      className: 'opt',
      textContent: o.label || o.value,
      role: f.multiple ? 'checkbox' : 'radio',
      ariaChecked: 'false',
      disabled,
    }),
  );
  const sync = () => buttons.forEach((b, i) => b.setAttribute('aria-checked', String(choiceSelected(hidden.value, values[i]))));
  buttons.forEach((b, i) =>
    b.addEventListener('click', () => {
      if (disabled) return;
      hidden.value = toggleChoice(hidden.value, values[i], { multiple: Boolean(f.multiple), options: values });
      sync();
      recomputeFormulas();
    }),
  );
  sync();
  return appendAll(group, hidden, buttons);
}

function integerInput(f, props = {}) {
  const input = el('input', {
    type: 'text',
    inputMode: 'numeric',
    pattern: '[0-9]*',
    name: f.name,
    autocomplete: 'off',
    ...props,
  });
  input.addEventListener('input', () => input.classList.toggle('invalid', !wholeNumberOk(input.value, f)));
  return input;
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
    if (!width || !height) return;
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
      setStatus($('guestSubmitStatus'), '', '');
    } catch (err) {
      setStatus($('guestSubmitStatus'), 'err', err.message);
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
      el('span', { textContent: 'Sign with finger, stylus, mouse, or upload image' }),
      appendAll(el('span', { className: 'sig-btns' }), upload, clear),
    ),
  );
}

function renderField(f, { value = undefined, locked = false } = {}) {
  const id = `f_${f.name}`;
  const isCalc = f.type === 'calculated';
  const fieldDisabled = locked || isCalc;
  const label = el(
    'label',
    { htmlFor: id },
    f.label || f.name,
    f.required ? el('span', { className: 'req', textContent: ' *' }) : null,
    locked ? el('span', { className: 'hint', textContent: ' (prefilled & locked)' }) : null,
  );
  const wrap = el('div', { className: `field${f.widget === 'multiline' || f.widget === 'signature' ? ' full' : ''}` });

  if (f.widget === 'checkbox') {
    const input = el('input', { type: 'checkbox', id, name: f.name, checked: Boolean(value), disabled: fieldDisabled });
    return appendAll(
      wrap,
      el(
        'label',
        { className: 'check' },
        input,
        el('span', { textContent: locked ? `${f.label || f.name} (locked)` : f.label || f.name }),
      ),
    );
  }
  if (f.widget === 'signature') return appendAll(wrap, label, signaturePad(f, id));
  if (f.widget === 'multiline') return appendAll(wrap, label, el('textarea', { id, name: f.name, value: value ?? '', disabled: fieldDisabled }));
  if (f.widget === 'select') {
    const opts = (f.options || []).map((o) => (typeof o === 'object' ? o : { value: o, label: o }));
    const sel = appendAll(
      el('select', { id, name: f.name, disabled: fieldDisabled }),
      opts.map((o) => el('option', { value: o.value, textContent: o.label || o.value || '—' })),
    );
    if (value != null) sel.value = String(value);
    return appendAll(wrap, label, sel);
  }
  if (f.widget === 'radio') {
    return appendAll(
      wrap,
      label,
      (f.options || []).map((o) =>
        el(
          'label',
          { className: 'check' },
          el('input', { type: 'radio', name: f.name, value: o.value, checked: value === o.value, disabled: fieldDisabled }),
          el('span', { textContent: o.label || o.value }),
        ),
      ),
    );
  }
  if (f.widget === 'choice') return appendAll(wrap, label, renderChoice(f, { value: value ?? '', disabled: fieldDisabled }));
  if (f.widget === 'integer') return appendAll(wrap, label, integerInput(f, { id, value: value ?? '', disabled: fieldDisabled }));

  return appendAll(
    wrap,
    label,
    el('input', {
      type: f.widget === 'date' && !isCalc ? 'date' : 'text',
      id,
      name: f.name,
      value: value ?? '',
      autocomplete: 'off',
      disabled: fieldDisabled,
      ...(isCalc ? { className: 'calc-field', readOnly: true, placeholder: 'Calculated automatically' } : {}),
    }),
  );
}

function renderGrid(def, fields, { values = {} } = {}) {
  const byKey = new Map(fields.map((f) => [`${f.grid.row}:${f.grid.leg}`, f]));
  const legs = def.grid.legs;
  const head = appendAll(
    el('tr'),
    el('th', { textContent: '' }),
    Array.from({ length: legs }, (_, i) => el('th', { textContent: `Leg ${i + 1}` })),
  );
  const body = el('tbody');
  let lastSection;
  for (const row of def.grid.rows) {
    if (row.section !== lastSection) {
      const title = (def.sections || []).find((s) => s.id === row.section)?.title || row.section;
      body.append(appendAll(el('tr', { className: 'section' }), el('th', { colSpan: legs + 1, textContent: title })));
      lastSection = row.section;
    }
    const tr = appendAll(el('tr'), el('th', { scope: 'row', textContent: row.label }));
    for (let leg = 1; leg <= legs; leg++) {
      const f = byKey.get(`${row.row}:${leg}`);
      if (!f) {
        tr.append(el('td'));
        continue;
      }
      const val = values[f.name];
      const isCalc = f.type === 'calculated';
      const cellDisabled = lockedSet.has(f.name) || isCalc;
      let cell;
      if (f.widget === 'choice') cell = renderChoice(f, { compact: true, value: val ?? '', disabled: cellDisabled });
      else if (f.widget === 'integer') cell = integerInput(f, { ariaLabel: f.label, value: val ?? '', disabled: cellDisabled });
      else if (f.widget === 'checkbox') {
        cell = el(
          'label',
          { className: 'cell-check' },
          el('input', { type: 'checkbox', name: f.name, ariaLabel: f.label, checked: Boolean(val), disabled: cellDisabled }),
        );
      } else {
        cell = el('input', {
          type: 'text',
          name: f.name,
          autocomplete: 'off',
          ariaLabel: f.label,
          value: val ?? '',
          disabled: cellDisabled,
          ...(isCalc ? { className: 'calc-field', readOnly: true, placeholder: 'Auto' } : {}),
        });
      }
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

function wireWhenChecked(f) {
  const box = inputNamed(f.name);
  if (!box) return;
  const apply = () => {
    for (const { name, value, locked } of forcedValues(f, box.checked)) {
      const target = inputNamed(name);
      if (!target || lockedSet.has(name)) continue;
      if (locked || target.disabled) target.value = value;
      target.disabled = locked;
      target.classList.remove('invalid');
    }
  };
  box.addEventListener('change', apply);
  if (box.checked) apply();
}

function renderFormFields(def, prefill = {}) {
  const form = $('guestFieldsForm');
  form.replaceChildren();
  signaturePads.clear();

  const gridFields = (def.fields || []).filter((f) => f.grid);
  const sections = def.sections && def.sections.length ? def.sections : [{ id: undefined, title: 'Form Details' }];
  for (const section of sections) {
    const fields = (def.fields || []).filter((f) => !f.grid && f.section === section.id);
    if (!fields.length) continue;
    form.append(
      appendAll(
        el('section', { className: 'card' }),
        el('h2', { textContent: section.title }),
        appendAll(
          el('div', { className: 'fields' }),
          fields.map((f) => renderField(f, { value: prefill[f.name], locked: lockedSet.has(f.name) })),
        ),
      ),
    );
  }
  if (gridFields.length && def.grid) {
    form.append(renderGrid(def, gridFields, { values: prefill }));
  }
  for (const f of def.fields || []) {
    if (f.whenChecked) wireWhenChecked(f);
  }
  recomputeFormulas();
}

function collectValues() {
  const calc = new Set((formDef?.fields || []).filter((f) => f.type === 'calculated').map((f) => f.name));
  const values = {};
  for (const input of $('guestFieldsForm').querySelectorAll('input, textarea, select')) {
    if (!input.name || calc.has(input.name) || lockedSet.has(input.name)) continue;
    if (input.type === 'checkbox') values[input.name] = input.checked;
    else if (input.type === 'radio') {
      if (input.checked) values[input.name] = input.value;
    } else if (input.value.trim()) values[input.name] = input.value;
  }
  for (const [name, get] of signaturePads) {
    if (calc.has(name) || lockedSet.has(name)) continue;
    const v = get();
    if (v) values[name] = v;
  }
  return values;
}

function recomputeFormulas() {
  if (!formDef?.fields?.some((f) => f.type === 'calculated' && typeof f.formula === 'string')) return;
  const merged = { ...(sessionData?.prefill || {}), ...collectValues() };
  const computed = evaluateFormFormulas(formDef, merged);
  for (const f of formDef.fields) {
    if (f.type !== 'calculated' || typeof f.formula !== 'string') continue;
    const inp = inputNamed(f.name);
    if (inp) inp.value = computed[f.name] ?? '';
  }
}

function selectedSerialLine() {
  if ($('guestSerialLineCard').hidden) return undefined;
  const v = $('guestSerialLineSelect').value.trim();
  return v || undefined;
}

function base64ToPdfUrl(base64) {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  if (lastPdfBlobUrl) URL.revokeObjectURL(lastPdfBlobUrl);
  lastPdfBlobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  return lastPdfBlobUrl;
}

async function handleSendEmailCode() {
  if (!sessionData) return;
  setStatus($('guestEmailCodeStatus'), '', '');
  $('sendEmailCodeBtn').disabled = true;
  try {
    const res = await fetch(`/api/guest/${encodeURIComponent(token)}/email-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
      cache: 'no-store',
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      setStatus($('guestEmailCodeStatus'), 'err', j.error || `Could not send verification code (${res.status}).`);
      return;
    }
    setStatus(
      $('guestEmailCodeStatus'),
      'ok',
      j.dryRun
        ? `Dry-run mode: verification code generated for ${j.maskedEmail}.`
        : `Verification code sent to ${j.maskedEmail}. Enter the 6-digit code above.`,
    );
    $('guestEmailCode').focus?.();
  } catch (err) {
    setStatus($('guestEmailCodeStatus'), 'err', err.message || 'Network error while sending code.');
  } finally {
    $('sendEmailCodeBtn').disabled = false;
  }
}

async function handlePreview() {
  if (!sessionData) return;
  setStatus($('guestSubmitStatus'), '', '');
  $('guestPreviewBtn').disabled = true;
  $('guestSubmitBtn').disabled = true;
  try {
    const res = await fetch(`/api/guest/${encodeURIComponent(token)}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: collectValues() }),
      cache: 'no-store',
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      setStatus($('guestSubmitStatus'), 'err', j.error || `Could not generate preview (${res.status}).`);
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener,noreferrer');
    setStatus($('guestSubmitStatus'), 'ok', 'Draft preview opened in a new tab.');
  } catch (err) {
    setStatus($('guestSubmitStatus'), 'err', err.message || 'Could not generate preview.');
  } finally {
    $('guestPreviewBtn').disabled = false;
    $('guestSubmitBtn').disabled = false;
  }
}

async function handleSubmit() {
  if (!sessionData) return;
  setStatus($('guestSubmitStatus'), '', '');
  const values = collectValues();
  const check = validateGuestSignSubmission({
    signerName: $('guestSignerName').value,
    intentConfirmed: $('guestIntentConfirm').checked,
    requireEmailCode: Boolean(sessionData.requireEmailCode),
    emailCode: $('guestEmailCode').value,
    signatureField: sessionData.signatureField,
    values,
  });
  if (!check.ok) {
    const elField = $(check.field);
    elField?.classList?.add('invalid');
    elField?.focus?.();
    setStatus($('guestSubmitStatus'), 'err', check.message);
    return;
  }

  $('guestPreviewBtn').disabled = true;
  $('guestSubmitBtn').disabled = true;
  try {
    const res = await fetch(`/api/guest/${encodeURIComponent(token)}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signerName: check.signerName,
        intentConfirmed: true,
        ...(check.emailCode ? { emailCode: check.emailCode } : {}),
        ...(selectedSerialLine() ? { serialLine: selectedSerialLine() } : {}),
        values,
      }),
      cache: 'no-store',
    });
    const j = await res.json().catch(() => ({}));
    if (res.status === 409 || res.status === 410 || res.status === 404) {
      showTerminal(res.status, j);
      return;
    }
    if (!res.ok) {
      setStatus($('guestSubmitStatus'), 'err', j.error || `Submission failed (${res.status}).`);
      return;
    }

    $('guestActiveWrap').hidden = true;
    $('guestCompleteTitle').textContent = `${j.formTitle || formDef.title} — Signed`;
    const receiptLines = [
      `Signer: ${j.signerName}`,
      `Signed at: ${j.signedAt ? new Date(j.signedAt).toLocaleString() : ''}`,
      ...(j.serial ? [`Serial: ${j.serial}`] : []),
      ...(j.pdfSha256 ? [`PDF SHA-256: ${j.pdfSha256}`] : []),
    ];
    $('guestReceiptDetails').textContent = receiptLines.join('\n');
    if (j.pdfBase64) {
      const dl = $('guestDownloadPdfLink');
      dl.href = base64ToPdfUrl(j.pdfBase64);
      dl.download = j.filename || 'signed-form.pdf';
      dl.hidden = false;
    }
    $('guestCompleteCard').hidden = false;
  } catch (err) {
    setStatus($('guestSubmitStatus'), 'err', err.message || 'Network error while submitting form.');
  } finally {
    $('guestPreviewBtn').disabled = false;
    $('guestSubmitBtn').disabled = false;
  }
}

// Synchronous bindings before init()
$('sendEmailCodeBtn').addEventListener('click', () => void handleSendEmailCode());
$('guestPreviewBtn').addEventListener('click', () => void handlePreview());
$('guestSubmitBtn').addEventListener('click', () => void handleSubmit());
$('guestFieldsForm').addEventListener('input', (e) => {
  e.target?.classList?.remove('invalid');
  recomputeFormulas();
});
$('guestFieldsForm').addEventListener('change', (e) => {
  e.target?.classList?.remove('invalid');
  recomputeFormulas();
});
for (const id of ['guestSignerName', 'guestEmailCode', 'guestIntentConfirm']) {
  $(id).addEventListener('input', () => $(id).classList.remove('invalid'));
  $(id).addEventListener('change', () => $(id).classList.remove('invalid'));
}

async function init() {
  mountThemeToggle(document.querySelector('header.top'));
  fetch('/api/config', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((c) => c?.branding && applyHeaderBranding(c.branding))
    .catch(() => {});
  if (!token) {
    showTerminal(404, { code: 'invalid_invite', error: 'No signing token found in this link.' });
    return;
  }

  try {
    const res = await fetch(`/api/guest/${encodeURIComponent(token)}`, { cache: 'no-store' });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      showTerminal(res.status, j);
      return;
    }

    sessionData = j;
    formDef = j.form;
    lockedSet = new Set(j.lockedFields || []);

    document.title = `${formDef.title} - Guest Signing`;
    $('guestFormTitle').textContent = formDef.title;
    $('guestFormDesc').textContent = formDef.description || '';
    $('guestExpiryMeta').textContent = `Expires ${new Date(j.expiresAt).toLocaleString()}`;
    if (formDef.grid) $('guestMain').classList.add('wide');

    if (j.recipientName) {
      $('guestGreetingBanner').textContent = `Prepared for ${j.recipientName}. Review any prefilled details, complete the remaining fields, and sign below.`;
      $('guestGreetingBanner').hidden = false;
      $('guestSignerName').value = j.recipientName;
    }

    if (formDef.serial?.mode === 'lines' && formDef.serial?.lineSource === 'picker' && (formDef.serial?.activeLines || []).length > 0) {
      $('guestSerialLineLabel').textContent = formDef.serial.scopeLabel || 'Serial Line';
      const sel = $('guestSerialLineSelect');
      sel.replaceChildren(
        el('option', { value: '', textContent: '— Select —' }),
        ...formDef.serial.activeLines.map((l) =>
          el('option', { value: l.lineKey, textContent: l.label && l.label !== l.lineKey ? `${l.label} (${l.lineKey})` : l.lineKey }),
        ),
      );
      $('guestSerialLineCard').hidden = false;
    }

    if (j.requireEmailCode) {
      $('guestEmailCodeBlock').hidden = false;
      $('guestEmailCodeHint').textContent = j.emailCodeSent
        ? `A 6-digit verification code was sent to ${j.maskedEmail}. Enter it below or request a new code.`
        : `Click "Send verification code" to email a 6-digit verification code to ${j.maskedEmail}.`;
    }

    $('guestIntentText').textContent = j.signingIntent;

    $('guestLoadingCard').hidden = true;
    $('guestActiveWrap').hidden = false;
    renderFormFields(formDef, j.prefill || {});
  } catch (err) {
    showTerminal(500, { error: err.message || 'Could not reach the server. Please try again.' });
  }
}

void init();
