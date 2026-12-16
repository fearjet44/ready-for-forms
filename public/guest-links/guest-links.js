import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import { formatAdminApiError, parseApiResponse } from '/admin/admin-logic.js';
import {
  guestStatusLabel,
  guestStatusPillKind,
  validateGuestInviteForm,
} from '/guest-links/guest-links-logic.js';

const $ = (id) => document.getElementById(id);

const CONTROLS = [
  'guestFormSelect',
  'guestRecipientName',
  'guestRecipientEmail',
  'guestTtlHours',
  'guestSerialLineSelect',
  'guestSendEmail',
  'guestRequireCode',
  'createGuestBtn',
  'guestFilterFormSelect',
];

let pageReady = false;
let enabledForms = [];
let currentInvites = [];
let preselectedFormId = new URLSearchParams(location.search).get('form') || '';

function setMsg(el, kind, text, { scroll = false } = {}) {
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  if (kind === 'err') el.setAttribute('role', 'alert');
  else if (kind === 'ok') el.setAttribute('role', 'status');
  el.textContent = text;
  if (scroll && kind && text) {
    el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }
}

function setControlsEnabled(enabled) {
  for (const id of CONTROLS) {
    const el = $(id);
    if (el) el.disabled = !enabled;
  }
}

function clearFieldInvalid(fieldId) {
  const el = $(fieldId);
  if (!el) return;
  el.classList.remove('invalid');
  el.removeAttribute('aria-invalid');
}

function markFieldInvalid(fieldId) {
  const el = $(fieldId);
  if (!el) return;
  el.classList.add('invalid');
  el.setAttribute('aria-invalid', 'true');
  el.focus?.();
}

function cell(text, cls = '') {
  const td = document.createElement('td');
  if (cls) td.className = cls;
  td.textContent = text;
  return td;
}

function pillCell(text, kind = '') {
  const td = document.createElement('td');
  const span = document.createElement('span');
  span.className = kind ? `pill ${kind}` : 'pill';
  span.textContent = text;
  td.append(span);
  return td;
}

function selectedFormMeta() {
  const id = $('guestFormSelect').value;
  return enabledForms.find((f) => f.id === id) || null;
}

function renderPrefillFields() {
  const form = selectedFormMeta();
  const wrap = $('prefillFieldsList');
  wrap.replaceChildren();

  const slWrap = $('guestSerialLineWrap');
  const slSel = $('guestSerialLineSelect');
  if (form?.serialPicker?.activeLines?.length) {
    slWrap.hidden = false;
    $('guestSerialLineLabel').textContent = `${form.serialPicker.label || 'Serial Line'} (optional)`;
    slSel.replaceChildren(
      Object.assign(document.createElement('option'), { value: '', textContent: '— Let guest choose —' }),
      ...form.serialPicker.activeLines.map((l) =>
        Object.assign(document.createElement('option'), {
          value: l.lineKey,
          textContent: l.label && l.label !== l.lineKey ? `${l.label} (${l.lineKey})` : l.lineKey,
        }),
      ),
    );
  } else {
    slWrap.hidden = true;
    slSel.replaceChildren();
  }

  if (!form || !form.fields?.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = 'Select a form to prefill fields.';
    wrap.append(p);
    return;
  }

  for (const f of form.fields) {
    const row = document.createElement('div');
    row.className = 'field';

    const labelRow = document.createElement('div');
    labelRow.style.display = 'flex';
    labelRow.style.justifyContent = 'space-between';
    labelRow.style.alignItems = 'center';
    labelRow.style.gap = '8px';

    const lbl = document.createElement('label');
    lbl.htmlFor = `pf_${f.name}`;
    lbl.textContent = f.label || f.name;

    const lockLbl = document.createElement('label');
    lockLbl.className = 'check';
    lockLbl.style.margin = '0';
    lockLbl.style.fontSize = '12px';
    const lockBox = document.createElement('input');
    lockBox.type = 'checkbox';
    lockBox.dataset.lockField = f.name;
    const lockSpan = document.createElement('span');
    lockSpan.textContent = 'Lock';
    lockLbl.append(lockBox, lockSpan);

    labelRow.append(lbl, lockLbl);
    row.append(labelRow);

    let input;
    if (f.widget === 'checkbox') {
      const checkWrap = document.createElement('label');
      checkWrap.className = 'check';
      input = document.createElement('input');
      input.type = 'checkbox';
      input.id = `pf_${f.name}`;
      input.dataset.prefillField = f.name;
      const span = document.createElement('span');
      span.textContent = 'Pre-checked';
      checkWrap.append(input, span);
      row.append(checkWrap);
    } else if (f.widget === 'select' || f.widget === 'radio' || f.widget === 'choice') {
      input = document.createElement('select');
      input.id = `pf_${f.name}`;
      input.dataset.prefillField = f.name;
      input.append(Object.assign(document.createElement('option'), { value: '', textContent: '— Leave blank —' }));
      for (const opt of f.options || []) {
        const val = typeof opt === 'object' ? opt.value : opt;
        const text = typeof opt === 'object' ? opt.label || opt.value : opt;
        if (!val) continue;
        input.append(Object.assign(document.createElement('option'), { value: val, textContent: text }));
      }
      row.append(input);
    } else if (f.widget === 'multiline') {
      input = document.createElement('textarea');
      input.id = `pf_${f.name}`;
      input.rows = 2;
      input.dataset.prefillField = f.name;
      row.append(input);
    } else {
      input = document.createElement('input');
      input.type = f.widget === 'date' ? 'date' : 'text';
      input.id = `pf_${f.name}`;
      input.dataset.prefillField = f.name;
      row.append(input);
    }
    wrap.append(row);
  }
}

function collectPrefillAndLocks() {
  const prefill = {};
  const lockedFields = [];
  for (const el of $('prefillFieldsList').querySelectorAll('[data-prefill-field]')) {
    const name = el.dataset.prefillField;
    if (el.type === 'checkbox') {
      if (el.checked) prefill[name] = true;
    } else if (el.value.trim() !== '') {
      prefill[name] = el.value.trim();
    }
  }
  for (const box of $('prefillFieldsList').querySelectorAll('[data-lock-field]')) {
    if (box.checked) lockedFields.push(box.dataset.lockField);
  }
  return { prefill, lockedFields };
}

function renderFormSelectors() {
  const sel = $('guestFormSelect');
  const prev = sel.value || preselectedFormId;
  sel.replaceChildren();
  if (!enabledForms.length) {
    sel.append(Object.assign(document.createElement('option'), { value: '', textContent: 'No forms enabled for guest signing' }));
    $('noEnabledFormsNotice').hidden = false;
    $('createGuestBtn').disabled = true;
    $('enabledFormsBadge').textContent = '0 opt-in forms';
    $('enabledFormsBadge').className = 'pill';
  } else {
    $('noEnabledFormsNotice').hidden = true;
    $('createGuestBtn').disabled = !pageReady;
    $('enabledFormsBadge').textContent = `${enabledForms.length} opt-in ${enabledForms.length === 1 ? 'form' : 'forms'}`;
    $('enabledFormsBadge').className = 'pill green';
    for (const f of enabledForms) {
      sel.append(Object.assign(document.createElement('option'), { value: f.id, textContent: `${f.title} (${f.id})` }));
    }
    if (prev && enabledForms.some((f) => f.id === prev)) {
      sel.value = prev;
    }
  }
  renderPrefillFields();

  const filterSel = $('guestFilterFormSelect');
  const prevFilter = filterSel.value;
  const formMap = new Map();
  for (const f of enabledForms) formMap.set(f.id, f.title);
  for (const inv of currentInvites) {
    if (!formMap.has(inv.formId)) formMap.set(inv.formId, inv.formTitle || inv.formId);
  }
  filterSel.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: 'All forms' }));
  for (const [id, title] of [...formMap.entries()].sort((a, b) => a[1].localeCompare(b[1]))) {
    filterSel.append(Object.assign(document.createElement('option'), { value: id, textContent: title }));
  }
  filterSel.value = [...filterSel.options].some((o) => o.value === prevFilter) ? prevFilter : '';
}

function renderInvitesTable() {
  const body = $('guestInvitesBody');
  body.replaceChildren();
  const filterId = $('guestFilterFormSelect').value;
  const rows = filterId ? currentInvites.filter((i) => i.formId === filterId) : currentInvites;
  $('invitesCountBadge').textContent = `${rows.length} ${rows.length === 1 ? 'link' : 'links'}`;

  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'hint';
    td.textContent = 'No guest signing links yet.';
    tr.append(td);
    body.append(tr);
    return;
  }

  for (const inv of rows) {
    const tr = document.createElement('tr');
    const recipientParts = [inv.recipientName, inv.recipientEmail].filter(Boolean);
    const recipientText = recipientParts.length ? recipientParts.join(' · ') : '—';
    const recipientTd = cell(recipientText);
    if (inv.requireEmailCode) {
      const tag = document.createElement('div');
      tag.className = 'hint';
      tag.textContent = inv.emailVerifiedAt ? 'Email code verified' : 'Email code required';
      recipientTd.append(tag);
    }

    const recTd = document.createElement('td');
    if (inv.submissionId != null) {
      const a = document.createElement('a');
      a.href = inv.submissionSerial
        ? `/records/?serial=${encodeURIComponent(inv.submissionSerial)}`
        : `/records/?formId=${encodeURIComponent(inv.formId)}`;
      a.textContent = inv.submissionSerial
        ? `${inv.submissionSerial} (#${inv.submissionId})`
        : `Record #${inv.submissionId}`;
      recTd.append(a);
      if (inv.signerName || inv.submissionSignerName) {
        const who = document.createElement('div');
        who.className = 'hint';
        who.textContent = `Signed by ${inv.signerName || inv.submissionSignerName}`;
        recTd.append(who);
      }
    } else {
      recTd.className = 'hint';
      recTd.textContent = '—';
    }

    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    if (inv.status === 'pending') {
      const revokeBtn = document.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'danger small';
      revokeBtn.textContent = 'Revoke';
      revokeBtn.addEventListener('click', () => {
        void revokeInvite(inv, revokeBtn);
      });
      actTd.append(revokeBtn);
    } else {
      const span = document.createElement('span');
      span.className = 'hint';
      span.textContent = inv.status === 'consumed' ? 'Completed' : guestStatusLabel(inv.status);
      actTd.append(span);
    }

    tr.append(
      cell(inv.formTitle || inv.formId),
      recipientTd,
      cell(`${inv.tokenPrefix}…`, 'mono'),
      pillCell(guestStatusLabel(inv.status), guestStatusPillKind(inv.status)),
      cell(inv.expiresAt ? new Date(inv.expiresAt).toLocaleString() : '—'),
      cell(inv.createdByDisplayName || '—'),
      recTd,
      actTd,
    );
    body.append(tr);
  }
}

async function refreshData() {
  const res = await authFetch('/api/guest-invites');
  const parsed = await parseApiResponse(res);
  if (!parsed.ok || !parsed.isJson || !Array.isArray(parsed.data?.invites)) {
    setMsg($('guestPageErr'), 'err', formatAdminApiError(parsed, 'Could not load guest signing links'));
    return false;
  }
  enabledForms = parsed.data.enabledForms || [];
  currentInvites = parsed.data.invites || [];
  renderFormSelectors();
  renderInvitesTable();
  return true;
}

async function revokeInvite(inv, triggerEl) {
  if (!pageReady) return;
  setMsg($('guestPageMsg'), '', '');
  triggerEl.disabled = true;
  try {
    const res = await authFetch(`/api/guest-invites/${encodeURIComponent(inv.id)}`, { method: 'DELETE' });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson) {
      setMsg($('guestPageMsg'), 'err', formatAdminApiError(parsed, 'Could not revoke guest signing link'), { scroll: true });
      return;
    }
    await refreshData();
    setMsg($('guestPageMsg'), 'ok', `Revoked guest link ${inv.tokenPrefix}….`, { scroll: true });
  } catch (err) {
    if (!err.authRequired) setMsg($('guestPageMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (pageReady) triggerEl.disabled = false;
  }
}

// Synchronous event bindings before async init()
$('guestFormSelect').addEventListener('change', () => {
  clearFieldInvalid('guestFormSelect');
  renderPrefillFields();
});

for (const id of ['guestRecipientName', 'guestRecipientEmail', 'guestTtlHours']) {
  $(id).addEventListener('input', () => clearFieldInvalid(id));
}

$('guestFilterFormSelect').addEventListener('change', () => {
  renderInvitesTable();
});

$('copyGuestUrlBtn').addEventListener('click', async () => {
  const url = $('guestRevealUrl').value;
  if (!url) return;
  try {
    await navigator.clipboard?.writeText(url);
    setMsg($('createGuestMsg'), 'ok', 'Guest signing link copied to clipboard.');
  } catch {
    $('guestRevealUrl').select?.();
    setMsg($('createGuestMsg'), 'ok', 'Link selected — press Copy to share.');
  }
});

$('createGuestForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('createGuestMsg'), '', '');
  for (const id of ['guestFormSelect', 'guestRecipientName', 'guestRecipientEmail', 'guestTtlHours']) {
    clearFieldInvalid(id);
  }
  if (!pageReady) return;

  const { prefill, lockedFields } = collectPrefillAndLocks();
  const check = validateGuestInviteForm({
    formId: $('guestFormSelect').value,
    recipientName: $('guestRecipientName').value,
    recipientEmail: $('guestRecipientEmail').value,
    requireEmailCode: $('guestRequireCode').checked,
    sendEmail: $('guestSendEmail').checked,
    ttlHours: $('guestTtlHours').value,
    serialLine: $('guestSerialLineWrap').hidden ? '' : $('guestSerialLineSelect').value,
    prefill,
    lockedFields,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('createGuestMsg'), 'err', check.message, { scroll: true });
    return;
  }

  $('createGuestBtn').disabled = true;
  try {
    const res = await authFetch('/api/guest-invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.guestUrl) {
      setMsg($('createGuestMsg'), 'err', formatAdminApiError(parsed, 'Could not create guest signing link'), { scroll: true });
      return;
    }

    const { invite, guestUrl, emailDelivery } = parsed.data;
    $('guestRevealUrl').value = guestUrl;
    $('openGuestUrlLink').href = guestUrl;
    const expStr = invite?.expiresAt ? new Date(invite.expiresAt).toLocaleString() : '';
    const emailNote = emailDelivery
      ? emailDelivery.sent
        ? ' · Emailed to recipient.'
        : emailDelivery.dryRun
          ? ' · Dry-run mode (email not sent).'
          : ` · ${emailDelivery.error || 'Email not sent; share manually.'}`
      : '';
    $('guestRevealMeta').textContent = `Prefix ${invite.tokenPrefix}… · Expires ${expStr}${emailNote}`;
    $('guestRevealBox').hidden = false;

    let copied = false;
    try {
      await navigator.clipboard?.writeText(guestUrl);
      copied = Boolean(navigator.clipboard?.writeText);
    } catch {
      copied = false;
    }
    setMsg(
      $('createGuestMsg'),
      'ok',
      copied
        ? 'One-time guest signing link created and copied to clipboard.'
        : 'One-time guest signing link created — copy and share it with the signer.',
      { scroll: true },
    );

    $('guestRecipientName').value = '';
    $('guestRecipientEmail').value = '';
    $('guestSendEmail').checked = false;
    $('guestRequireCode').checked = false;
    renderPrefillFields();
    await refreshData();
  } catch (err) {
    if (!err.authRequired) setMsg($('createGuestMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (pageReady && enabledForms.length) $('createGuestBtn').disabled = false;
  }
});

async function init() {
  try {
    const authState = await fetchAuthState();
    if (!authState) {
      setMsg($('guestPageErr'), 'err', 'Unable to verify your session. Reload and sign in again.');
      return;
    }
    if (!authState.authenticated && authState.mfaRequired) {
      redirectToMfa();
      return;
    }
    if (!authState.authenticated || !authState.user) {
      redirectToLogin();
      return;
    }
    renderNav(authState.user);
    if (authState.plan !== 'solo' && !(typeof authState.user.canSign === 'boolean' ? authState.user.canSign : authState.user.role !== 'viewer')) {
      setMsg($('guestPageErr'), 'err', 'A signing-capable role is required to manage guest signing links.');
      return;
    }
    pageReady = true;
    setControlsEnabled(true);
    await refreshData();
  } catch (err) {
    setMsg($('guestPageErr'), 'err', err.message || 'Failed to load guest signing links.');
  }
}

void init();
