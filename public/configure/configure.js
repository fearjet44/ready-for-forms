import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import { formatAdminApiError, parseApiResponse } from '/admin/admin-logic.js';
import {
  computeEffectiveNextNumber,
  CONFIGURABLE_STAGE_ROLES,
  expandPrefixTemplate,
  formatSerialPreview,
  validateCrewListInput,
  validateMelCalendarInput,
  validateSerialSchemeInput,
  validateSerialScopeInput,
  validateStageRolesInput,
  validateVoidSerialInput,
} from '/configure/configure-logic.js';

const $ = (id) => document.getElementById(id);

const ALL_CONTROLS = [
  'schemePerTail',
  'schemeGlobal',
  'saveSchemeBtn',
  'globalPrefix',
  'globalPadding',
  'globalStart',
  'saveGlobalBtn',
  'viewGlobalSerialsBtn',
  'tailScope',
  'tailPrefix',
  'tailPadding',
  'tailStart',
  'saveTailScopeBtn',
  'resetTailFormBtn',
  'ledgerScopeFilter',
  'ledgerStatusFilter',
  'ledgerQuery',
  'ledgerSearchBtn',
  'ledgerResetBtn',
  'melBasisUtc',
  'melBasisLocal',
  'melTimeZone',
  'saveMelBasisBtn',
  'crewEntries',
  'crewIncludeUsers',
  'saveCrewListBtn',
];

let cfgReady = false;
let currentSettings = null;
let tailPrefixTouched = false;
let voidModalState = null;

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
  for (const id of ALL_CONTROLS) {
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

function findScope(scopeName) {
  const target = String(scopeName || '').trim().toUpperCase();
  return (currentSettings?.scopes || []).find((s) => s.scope.toUpperCase() === target) || null;
}

function renderActiveBadges(scheme) {
  const isGlobal = scheme === 'global';
  const gBadge = $('globalActiveBadge');
  gBadge.textContent = isGlobal ? 'Active scheme' : 'Standby';
  gBadge.className = isGlobal ? 'pill green' : 'pill';

  const pBadge = $('perTailActiveBadge');
  pBadge.textContent = isGlobal ? 'Standby' : 'Active scheme';
  pBadge.className = isGlobal ? 'pill' : 'pill green';
}

function renderGlobalSection(settings) {
  const existing = (settings.scopes || []).find((s) => s.scope === 'global') || null;
  const gDefaults = settings.defaults?.global || { prefix: '', padding: 6, startNumber: 1 };

  $('globalPrefix').value = existing ? existing.prefix : gDefaults.prefix;
  $('globalPadding').value = String(existing ? existing.padding : gDefaults.padding);
  $('globalStart').value = String(existing ? existing.startNumber : gDefaults.startNumber);

  if (existing) {
    $('globalStatusSummary').textContent = `Configured · Next serial: "${existing.nextFormatted}" (#${existing.nextNumber}) · Issued: ${existing.issuedCount}, Void: ${existing.voidCount}`;
  } else {
    const preview = formatSerialPreview(gDefaults.prefix, gDefaults.padding, gDefaults.startNumber);
    $('globalStatusSummary').textContent = `Not initialized yet · First issue would be "${preview}" (#${gDefaults.startNumber})`;
  }
  updateGlobalPreview();
}

function renderTailScopesTable(settings) {
  const body = $('tailScopesBody');
  body.replaceChildren();
  const tails = (settings.scopes || []).filter((s) => s.scope !== 'global');
  if (!tails.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'hint';
    td.textContent = 'No per-tail scopes configured yet. Add a tail below or issue the first form for that aircraft.';
    tr.append(td);
    body.append(tr);
    return;
  }

  for (const s of tails) {
    const tr = document.createElement('tr');
    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'secondary small';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => loadTailIntoForm(s));

    const serialsBtn = document.createElement('button');
    serialsBtn.type = 'button';
    serialsBtn.className = 'secondary small';
    serialsBtn.textContent = 'Serials';
    serialsBtn.addEventListener('click', () => focusLedgerScope(s.scope));

    actTd.append(editBtn, serialsBtn);

    tr.append(
      cell(s.scope, 'mono'),
      cell(JSON.stringify(s.prefix), 'mono'),
      cell(String(s.padding), 'mono'),
      cell(String(s.startNumber), 'mono'),
      cell(String(s.nextNumber), 'mono'),
      cell(s.nextFormatted, 'mono'),
      cell(`${s.issuedCount} / ${s.voidCount}`, 'mono'),
      actTd,
    );
    body.append(tr);
  }
}

function resetTailForm() {
  const pDefaults = currentSettings?.defaults?.perTail || { prefixTemplate: '{tail:3} ', padding: 6, startNumber: 1 };
  $('tailScope').value = '';
  $('tailPrefix').value = '';
  $('tailPadding').value = String(pDefaults.padding);
  $('tailStart').value = String(pDefaults.startNumber);
  tailPrefixTouched = false;
  clearFieldInvalid('tailScope');
  clearFieldInvalid('tailPrefix');
  clearFieldInvalid('tailPadding');
  clearFieldInvalid('tailStart');
  updateTailPreview();
}

function loadTailIntoForm(scopeObj) {
  $('tailScope').value = scopeObj.scope;
  $('tailPrefix').value = scopeObj.prefix;
  $('tailPadding').value = String(scopeObj.padding);
  $('tailStart').value = String(scopeObj.startNumber);
  tailPrefixTouched = true;
  clearFieldInvalid('tailScope');
  clearFieldInvalid('tailPrefix');
  clearFieldInvalid('tailPadding');
  clearFieldInvalid('tailStart');
  setMsg($('tailScopeMsg'), '', '');
  updateTailPreview();
  $('tailStart').focus?.();
  $('tailScopeForm').scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
}

function renderScopePreview(el, { scope, prefix, padding, startRaw, existing }) {
  const startNum = /^\d+$/.test(String(startRaw).trim()) ? Number(String(startRaw).trim()) : null;
  const padNum = /^\d+$/.test(String(padding).trim()) ? Number(String(padding).trim()) : null;
  if (startNum === null || padNum === null || padNum > 12) {
    el.textContent = 'Enter a whole padding (0–12) and START number to preview the next serial.';
    return;
  }
  const effectiveNext = computeEffectiveNextNumber(startNum, existing?.nextNumber ?? null);
  const formatted = formatSerialPreview(prefix, padNum, effectiveNext);
  const keptNote =
    existing && startNum < existing.nextNumber
      ? ` — counter already at #${existing.nextNumber}; lowering START will keep #${existing.nextNumber}`
      : '';
  el.textContent = `Preview for ${scope}: next serial "${formatted}" (#${effectiveNext})${keptNote}`;
}

function updateGlobalPreview() {
  const existing = (currentSettings?.scopes || []).find((s) => s.scope === 'global') || null;
  renderScopePreview($('globalPreview'), {
    scope: 'global',
    prefix: $('globalPrefix').value,
    padding: $('globalPadding').value,
    startRaw: $('globalStart').value,
    existing,
  });
}

function updateTailPreview() {
  const rawTail = $('tailScope').value.trim().toUpperCase();
  if (!rawTail) {
    $('tailPreview').textContent = 'Enter an aircraft tail number above to preview its next serial.';
    return;
  }
  const existing = findScope(rawTail);
  renderScopePreview($('tailPreview'), {
    scope: rawTail,
    prefix: $('tailPrefix').value,
    padding: $('tailPadding').value,
    startRaw: $('tailStart').value,
    existing,
  });
}

function renderSettings(settings, { resetTail = false } = {}) {
  currentSettings = settings;
  $('schemePerTail').checked = settings.scheme === 'per-tail';
  $('schemeGlobal').checked = settings.scheme === 'global';
  renderActiveBadges(settings.scheme);
  renderGlobalSection(settings);
  renderTailScopesTable(settings);
  if (resetTail || (!$('tailScope').value.trim() && !$('tailPadding').value && !$('tailStart').value)) {
    resetTailForm();
  } else {
    updateTailPreview();
  }
}

async function refreshSettings({ resetTail = false } = {}) {
  try {
    const res = await authFetch('/api/admin/serial-settings');
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.scheme) {
      setMsg($('cfgErr'), 'err', formatAdminApiError(parsed, 'Could not load serial configuration'));
      return false;
    }
    setMsg($('cfgErr'), '', '');
    renderSettings(parsed.data, { resetTail });
    return true;
  } catch (err) {
    if (!err.authRequired) {
      setMsg($('cfgErr'), 'err', err.message || 'Could not load serial configuration.');
    }
    return false;
  }
}

function cell(text, className = '') {
  const td = document.createElement('td');
  if (className) td.className = className;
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

function renderLedgerScopesFilter(scopes) {
  const sel = $('ledgerScopeFilter');
  const prev = sel.value;
  sel.replaceChildren();
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'All scopes';
  sel.append(allOpt);

  for (const s of scopes || []) {
    const opt = document.createElement('option');
    opt.value = s.scope;
    opt.textContent =
      s.scope === 'global'
        ? 'global (Organization)'
        : s.isDocumentScope
          ? `${s.scope} (Document)`
          : s.scope;
    sel.append(opt);
  }
  if (prev && (scopes || []).some((s) => s.scope === prev)) {
    sel.value = prev;
  } else {
    sel.value = '';
  }
}

function renderSerialLedger(serials) {
  const body = $('serialLedgerBody');
  body.replaceChildren();
  if (!serials.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'hint';
    td.textContent = 'No matching serials found.';
    tr.append(td);
    body.append(tr);
    return;
  }

  for (const s of serials) {
    const tr = document.createElement('tr');

    const issuedParts = [s.issuedAt ? new Date(s.issuedAt).toLocaleString() : '—'];
    if (s.issuedByName) issuedParts.push(s.issuedByName);

    const linkedTd = document.createElement('td');
    if (s.submissionId != null) {
      const link = document.createElement('a');
      link.href = `/records/?serial=${encodeURIComponent(s.formatted)}`;
      link.textContent = `${s.submissionFormId || 'Submission'} #${s.submissionId}${s.submissionTail ? ` (${s.submissionTail})` : ''}`;
      linkedTd.append(link);
      if (s.submissionStatus === 'void') {
        linkedTd.append(document.createTextNode(' · void'));
      }
      if (s.linkedCount > 0) {
        linkedTd.append(document.createTextNode(` (+${s.linkedCount} linked)`));
      }
    } else if (s.batchDocumentId != null) {
      linkedTd.textContent = `Batch #${s.batchId ?? '?'} — ${s.batchDocumentFilename || `doc #${s.batchDocumentId}`} (${s.batchDocumentStatus || 'unknown'})`;
    } else {
      linkedTd.className = 'hint';
      linkedTd.textContent = 'Manual / unlinked';
    }

    let voidText = '—';
    if (s.status === 'void') {
      const when = s.voidedAt ? ` (${new Date(s.voidedAt).toLocaleString()}${s.voidedByName ? ` · ${s.voidedByName}` : ''})` : '';
      voidText = `${s.voidReason || '—'}${when}`;
    }

    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    if (s.status === 'issued') {
      if (s.batchDocumentStatus === 'signing') {
        const span = document.createElement('span');
        span.className = 'hint';
        span.textContent = 'Signing…';
        actTd.append(span);
      } else {
        const voidBtn = document.createElement('button');
        voidBtn.type = 'button';
        voidBtn.className = 'danger small';
        voidBtn.textContent = 'Void';
        voidBtn.addEventListener('click', () => openVoidModal(s, voidBtn));
        actTd.append(voidBtn);
      }
    } else {
      const span = document.createElement('span');
      span.className = 'hint';
      span.textContent = 'Consumed';
      actTd.append(span);
    }

    tr.append(
      cell(s.formatted, 'mono'),
      cell(s.scope, 'mono'),
      pillCell(s.status, s.status === 'void' ? 'red' : 'green'),
      cell(issuedParts.join(' · '), 'mono'),
      linkedTd,
      cell(voidText),
      actTd,
    );
    body.append(tr);
  }
}

async function refreshSerialLedger() {
  const btn = $('ledgerSearchBtn');
  btn.disabled = true;
  try {
    const params = new URLSearchParams();
    const scopeVal = $('ledgerScopeFilter').value.trim();
    const statusVal = $('ledgerStatusFilter').value.trim();
    const queryVal = $('ledgerQuery').value.trim();
    if (scopeVal) params.set('scope', scopeVal);
    if (statusVal) params.set('status', statusVal);
    if (queryVal) params.set('q', queryVal);
    const qs = params.toString();

    const res = await authFetch(`/api/admin/serials${qs ? `?${qs}` : ''}`);
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !Array.isArray(parsed.data?.serials)) {
      setMsg($('ledgerMsg'), 'err', formatAdminApiError(parsed, 'Could not load serial ledger'));
      return false;
    }
    renderLedgerScopesFilter(parsed.data.scopes || []);
    renderSerialLedger(parsed.data.serials);
    return true;
  } catch (err) {
    if (!err.authRequired) {
      setMsg($('ledgerMsg'), 'err', err.message || 'Could not load serial ledger.');
    }
    return false;
  } finally {
    if (cfgReady) btn.disabled = false;
  }
}

function focusLedgerScope(scopeName) {
  if (!cfgReady) return;
  const sel = $('ledgerScopeFilter');
  if (scopeName && ![...sel.options].some((o) => o.value === scopeName)) {
    const opt = document.createElement('option');
    opt.value = scopeName;
    opt.textContent = scopeName;
    sel.append(opt);
  }
  sel.value = scopeName || '';
  $('ledgerStatusFilter').value = '';
  $('ledgerQuery').value = '';
  setMsg($('ledgerMsg'), '', '');
  $('serialLedgerCard').scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  void refreshSerialLedger();
}

function openVoidModal(serialObj, triggerEl = null) {
  voidModalState = { serial: serialObj, triggerEl, busy: false };
  $('voidModalForm').reset();
  clearFieldInvalid('voidReason');
  setMsg($('voidModalMsg'), '', '');
  $('voidModalTitle').textContent = `Void serial ${serialObj.formatted}`;
  const parts = [`Scope: ${serialObj.scope} (#${serialObj.number}).`];
  if (serialObj.submissionId != null) {
    const extra = serialObj.linkedCount > 0 ? ` and ${serialObj.linkedCount} linked form${serialObj.linkedCount === 1 ? '' : 's'}` : '';
    parts.push(`Linked submission #${serialObj.submissionId}${extra} will also be marked void.`);
  } else if (serialObj.batchDocumentId != null) {
    parts.push(`Batch document "${serialObj.batchDocumentFilename || `#${serialObj.batchDocumentId}`}" will show its serial as voided.`);
  }
  $('voidModalDesc').textContent = parts.join(' ');
  $('voidModalSubmitBtn').disabled = false;
  $('voidModalCancelBtn').disabled = false;
  $('voidSerialModal').hidden = false;
  $('voidReason').focus?.();
}

function closeVoidModal({ restoreFocus = true } = {}) {
  const prev = voidModalState?.triggerEl;
  voidModalState = null;
  $('voidSerialModal').hidden = true;
  $('voidModalForm').reset();
  clearFieldInvalid('voidReason');
  setMsg($('voidModalMsg'), '', '');
  if (restoreFocus) prev?.focus?.();
}

// Synchronously register all listeners before async init().
for (const id of ['globalPrefix', 'globalPadding', 'globalStart']) {
  $(id).addEventListener('input', () => {
    clearFieldInvalid(id);
    updateGlobalPreview();
  });
}

for (const id of ['tailPadding', 'tailStart']) {
  $(id).addEventListener('input', () => {
    clearFieldInvalid(id);
    updateTailPreview();
  });
}

$('tailPrefix').addEventListener('input', () => {
  tailPrefixTouched = true;
  clearFieldInvalid('tailPrefix');
  updateTailPreview();
});

$('tailScope').addEventListener('input', () => {
  clearFieldInvalid('tailScope');
  const rawTail = $('tailScope').value.trim().toUpperCase();
  const existing = rawTail ? findScope(rawTail) : null;
  if (!tailPrefixTouched) {
    if (existing) {
      $('tailPrefix').value = existing.prefix;
      $('tailPadding').value = String(existing.padding);
      $('tailStart').value = String(existing.startNumber);
    } else if (rawTail) {
      const tpl = currentSettings?.defaults?.perTail?.prefixTemplate ?? '{tail:3} ';
      $('tailPrefix').value = expandPrefixTemplate(tpl, rawTail);
    } else {
      $('tailPrefix').value = '';
    }
  }
  updateTailPreview();
});

$('resetTailFormBtn').addEventListener('click', () => {
  if (!cfgReady) return;
  resetTailForm();
  setMsg($('tailScopeMsg'), '', '');
});

$('viewGlobalSerialsBtn').addEventListener('click', () => {
  focusLedgerScope('global');
});

$('ledgerFilterForm').addEventListener('submit', (e) => {
  e.preventDefault();
  setMsg($('ledgerMsg'), '', '');
  if (!cfgReady) {
    setMsg($('ledgerMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }
  void refreshSerialLedger();
});

$('ledgerResetBtn').addEventListener('click', () => {
  if (!cfgReady) return;
  $('ledgerScopeFilter').value = '';
  $('ledgerStatusFilter').value = '';
  $('ledgerQuery').value = '';
  setMsg($('ledgerMsg'), '', '');
  void refreshSerialLedger();
});

$('voidReason').addEventListener('input', () => clearFieldInvalid('voidReason'));

$('voidModalForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!voidModalState || voidModalState.busy) return;
  setMsg($('voidModalMsg'), '', '');
  clearFieldInvalid('voidReason');

  const { serial } = voidModalState;
  const check = validateVoidSerialInput({
    scope: serial.scope,
    number: serial.number,
    reason: $('voidReason').value,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('voidModalMsg'), 'err', check.message);
    return;
  }

  voidModalState.busy = true;
  $('voidModalSubmitBtn').disabled = true;
  $('voidModalCancelBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/serials/void', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.serial) {
      setMsg($('voidModalMsg'), 'err', formatAdminApiError(parsed, 'Could not void serial'));
      return;
    }
    const v = parsed.data.serial;
    if (parsed.data.settings) renderSettings(parsed.data.settings);
    await refreshSerialLedger();
    closeVoidModal();
    setMsg($('ledgerMsg'), 'ok', `Voided serial ${v.formatted} permanently. Reason: "${v.voidReason}".`, { scroll: true });
  } catch (err) {
    if (!err.authRequired) setMsg($('voidModalMsg'), 'err', err.message || 'Could not void serial');
  } finally {
    if (voidModalState) {
      voidModalState.busy = false;
      $('voidModalSubmitBtn').disabled = false;
      $('voidModalCancelBtn').disabled = false;
    }
  }
});

$('voidModalCancelBtn').addEventListener('click', () => closeVoidModal());
$('voidSerialModal').addEventListener('click', (e) => {
  if (e.target === $('voidSerialModal') && !voidModalState?.busy) closeVoidModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && voidModalState && !voidModalState.busy && !$('voidSerialModal').hidden) {
    closeVoidModal();
  }
});

$('serialSchemeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('schemeMsg'), '', '');
  clearFieldInvalid('schemePerTail');
  if (!cfgReady) {
    setMsg($('schemeMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }

  const chosen = $('schemeGlobal').checked ? 'global' : $('schemePerTail').checked ? 'per-tail' : '';
  const check = validateSerialSchemeInput(chosen);
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('schemeMsg'), 'err', check.message, { scroll: true });
    return;
  }

  $('saveSchemeBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/serial-settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.scheme) {
      setMsg($('schemeMsg'), 'err', formatAdminApiError(parsed, 'Could not save numbering scheme'), { scroll: true });
      return;
    }
    renderSettings(parsed.data);
    setMsg(
      $('schemeMsg'),
      'ok',
      parsed.data.scheme === 'global'
        ? 'Organization serial scheme set to plain sequential (global).'
        : 'Organization serial scheme set to per-tail.',
      { scroll: true },
    );
  } catch (err) {
    if (!err.authRequired) setMsg($('schemeMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (cfgReady) $('saveSchemeBtn').disabled = false;
  }
});

$('globalScopeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('globalMsg'), '', '');
  for (const id of ['globalPrefix', 'globalPadding', 'globalStart']) clearFieldInvalid(id);
  if (!cfgReady) {
    setMsg($('globalMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }

  const check = validateSerialScopeInput({
    scope: 'global',
    prefix: $('globalPrefix').value,
    padding: $('globalPadding').value,
    startNumber: $('globalStart').value,
    allowGlobal: true,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('globalMsg'), 'err', check.message, { scroll: true });
    return;
  }

  $('saveGlobalBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/serial-scopes', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.scope) {
      setMsg($('globalMsg'), 'err', formatAdminApiError(parsed, 'Could not save global serial settings'), { scroll: true });
      return;
    }
    renderSettings(parsed.data.settings);
    const s = parsed.data.scope;
    const keptText = parsed.data.counterKept
      ? ` Lowering START did not move the counter backwards; next serial remains "${s.nextFormatted}" (#${s.nextNumber}).`
      : ` Next serial: "${s.nextFormatted}" (#${s.nextNumber}).`;
    setMsg($('globalMsg'), 'ok', `Saved global serial settings.${keptText}`, { scroll: true });
  } catch (err) {
    if (!err.authRequired) setMsg($('globalMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (cfgReady) $('saveGlobalBtn').disabled = false;
  }
});

$('tailScopeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('tailScopeMsg'), '', '');
  for (const id of ['tailScope', 'tailPrefix', 'tailPadding', 'tailStart']) clearFieldInvalid(id);
  if (!cfgReady) {
    setMsg($('tailScopeMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }

  const check = validateSerialScopeInput({
    scope: $('tailScope').value,
    prefix: $('tailPrefix').value,
    padding: $('tailPadding').value,
    startNumber: $('tailStart').value,
    allowGlobal: false,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('tailScopeMsg'), 'err', check.message, { scroll: true });
    return;
  }

  $('saveTailScopeBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/serial-scopes', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.scope) {
      setMsg($('tailScopeMsg'), 'err', formatAdminApiError(parsed, 'Could not save tail settings'), { scroll: true });
      return;
    }
    renderSettings(parsed.data.settings, { resetTail: true });
    const s = parsed.data.scope;
    const keptText = parsed.data.counterKept
      ? ` Lowering START did not move the counter backwards; next serial remains "${s.nextFormatted}" (#${s.nextNumber}).`
      : ` Next serial: "${s.nextFormatted}" (#${s.nextNumber}).`;
    setMsg($('tailScopeMsg'), 'ok', `Saved ${s.scope}.${keptText}`, { scroll: true });
  } catch (err) {
    if (!err.authRequired) setMsg($('tailScopeMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (cfgReady) $('saveTailScopeBtn').disabled = false;
  }
});

function syncMelTimeZoneEnabled() {
  if (!cfgReady) return;
  $('melTimeZone').disabled = !$('melBasisLocal').checked;
  if (!$('melBasisLocal').checked) clearFieldInvalid('melTimeZone');
}

function renderOrgSettings(data) {
  const maint = data?.maintenance || { melCalendarBasis: 'utc', melTimeZone: null };
  $('melBasisUtc').checked = maint.melCalendarBasis !== 'local';
  $('melBasisLocal').checked = maint.melCalendarBasis === 'local';
  $('melTimeZone').value = maint.melTimeZone || '';
  syncMelTimeZoneEnabled();

  const crew = data?.crew || { entries: [], includeActiveUsers: true, effectiveCrew: [] };
  $('crewEntries').value = (crew.entries || []).join('\n');
  $('crewIncludeUsers').checked = crew.includeActiveUsers !== false;
  $('crewEffectivePreview').textContent = (crew.effectiveCrew || []).length
    ? `Active suggestions (${crew.effectiveCrew.length}): ${crew.effectiveCrew.join(', ')}`
    : 'No crew suggestions active yet.';

  const body = $('stageRolesBody');
  body.replaceChildren();
  const list = data?.stageRoles?.configurableStages || [];
  if (!list.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.className = 'hint';
    td.textContent = 'No forms currently declare configurable stage signers.';
    tr.append(td);
    body.append(tr);
    return;
  }

  for (const item of list) {
    const tr = document.createElement('tr');
    const rolesTd = document.createElement('td');
    const rolesWrap = document.createElement('div');
    rolesWrap.className = 'scope-list';
    const boxes = new Map();
    for (const role of CONFIGURABLE_STAGE_ROLES) {
      const lbl = document.createElement('label');
      lbl.className = 'check';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = role;
      box.checked = item.effectiveRoles.includes(role);
      box.disabled = !cfgReady;
      boxes.set(role, box);
      const span = document.createElement('span');
      span.textContent = role;
      lbl.append(box, span);
      rolesWrap.append(lbl);
    }
    rolesTd.append(rolesWrap);

    const policyText = item.hasOverride
      ? `Override (default: ${item.defaultRoles.join(', ')})`
      : `Default (${item.defaultRoles.join(', ')})`;

    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'small';
    saveBtn.textContent = 'Save';
    saveBtn.disabled = !cfgReady;
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'secondary small';
    resetBtn.textContent = 'Reset to default';
    resetBtn.disabled = !cfgReady || !item.hasOverride;

    saveBtn.addEventListener('click', () => {
      const picked = CONFIGURABLE_STAGE_ROLES.filter((r) => boxes.get(r)?.checked);
      void saveStageRoleOverride({ formId: item.formId, stageId: item.stageId, roles: picked, buttons: [saveBtn, resetBtn] });
    });
    resetBtn.addEventListener('click', () => {
      void saveStageRoleOverride({ formId: item.formId, stageId: item.stageId, roles: null, buttons: [saveBtn, resetBtn] });
    });

    actTd.append(saveBtn, resetBtn);
    tr.append(
      cell(item.formTitle || item.formId),
      cell(`${item.stageTitle} (${item.stageId})`),
      rolesTd,
      pillCell(policyText, item.hasOverride ? 'amber' : 'green'),
      actTd,
    );
    body.append(tr);
  }
}

async function saveStageRoleOverride({ formId, stageId, roles, buttons = [] }) {
  setMsg($('stageRolesMsg'), '', '');
  if (!cfgReady) return;
  let payload;
  if (roles === null) {
    payload = { formId, stageId, roles: null };
  } else {
    const check = validateStageRolesInput(roles);
    if (!check.ok) {
      setMsg($('stageRolesMsg'), 'err', check.message, { scroll: true });
      return;
    }
    payload = { formId, stageId, roles: check.value };
  }
  buttons.forEach((b) => (b.disabled = true));
  try {
    const res = await authFetch('/api/admin/org-settings/stage-roles', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.stageRoles) {
      setMsg($('stageRolesMsg'), 'err', formatAdminApiError(parsed, 'Could not save stage signer roles'), { scroll: true });
      return;
    }
    renderOrgSettings(parsed.data);
    setMsg(
      $('stageRolesMsg'),
      'ok',
      roles === null
        ? `Reset ${formId}.${stageId} signer roles to default.`
        : `Saved ${formId}.${stageId} signer roles: ${payload.roles.join(', ')}.`,
      { scroll: true },
    );
  } catch (err) {
    if (!err.authRequired) setMsg($('stageRolesMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (cfgReady) buttons.forEach((b) => (b.disabled = false));
  }
}

async function refreshOrgSettings() {
  try {
    const res = await authFetch('/api/admin/org-settings');
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.maintenance) {
      setMsg($('cfgErr'), 'err', formatAdminApiError(parsed, 'Could not load maintenance & form configuration'));
      return false;
    }
    renderOrgSettings(parsed.data);
    return true;
  } catch (err) {
    if (!err.authRequired) {
      setMsg($('cfgErr'), 'err', err.message || 'Could not load maintenance & form configuration.');
    }
    return false;
  }
}

$('melBasisUtc').addEventListener('change', syncMelTimeZoneEnabled);
$('melBasisLocal').addEventListener('change', syncMelTimeZoneEnabled);
$('melTimeZone').addEventListener('input', () => clearFieldInvalid('melTimeZone'));

$('melCalendarForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('melBasisMsg'), '', '');
  clearFieldInvalid('melBasisUtc');
  clearFieldInvalid('melTimeZone');
  if (!cfgReady) {
    setMsg($('melBasisMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }

  const basis = $('melBasisLocal').checked ? 'local' : $('melBasisUtc').checked ? 'utc' : '';
  const check = validateMelCalendarInput({
    melCalendarBasis: basis,
    melTimeZone: $('melTimeZone').value,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('melBasisMsg'), 'err', check.message, { scroll: true });
    return;
  }

  $('saveMelBasisBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/org-settings/maintenance', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.maintenance) {
      setMsg($('melBasisMsg'), 'err', formatAdminApiError(parsed, 'Could not save MEL calendar basis'), { scroll: true });
      return;
    }
    renderOrgSettings(parsed.data);
    const m = parsed.data.maintenance;
    setMsg(
      $('melBasisMsg'),
      'ok',
      m.melCalendarBasis === 'local'
        ? `MEL calendar-day basis set to local (${m.melTimeZone}, 2359 L).`
        : 'MEL calendar-day basis set to UTC (2359Z).',
      { scroll: true },
    );
  } catch (err) {
    if (!err.authRequired) setMsg($('melBasisMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (cfgReady) $('saveMelBasisBtn').disabled = false;
  }
});

$('crewEntries').addEventListener('input', () => clearFieldInvalid('crewEntries'));

$('crewListForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('crewListMsg'), '', '');
  clearFieldInvalid('crewEntries');
  if (!cfgReady) {
    setMsg($('crewListMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }

  const check = validateCrewListInput({
    entriesText: $('crewEntries').value,
    includeActiveUsers: $('crewIncludeUsers').checked,
  });
  if (!check.ok) {
    markFieldInvalid(check.field || 'crewEntries');
    setMsg($('crewListMsg'), 'err', check.message, { scroll: true });
    return;
  }

  $('saveCrewListBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/org-settings/crew', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.crew) {
      setMsg($('crewListMsg'), 'err', formatAdminApiError(parsed, 'Could not save crew pick list'), { scroll: true });
      return;
    }
    renderOrgSettings(parsed.data);
    setMsg(
      $('crewListMsg'),
      'ok',
      `Saved crew roster (${parsed.data.crew.effectiveCrew.length} total pick-list suggestion${parsed.data.crew.effectiveCrew.length === 1 ? '' : 's'}).`,
      { scroll: true },
    );
  } catch (err) {
    if (!err.authRequired) setMsg($('crewListMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (cfgReady) $('saveCrewListBtn').disabled = false;
  }
});

async function init() {
  try {
    const authState = await fetchAuthState();
    if (!authState) {
      setMsg(
        $('cfgErr'),
        'err',
        'Unable to verify your session. If you are behind an access proxy or your session expired, reload this page and sign in again.',
      );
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

    const currentUser = authState.user;
    renderNav(currentUser);
    if (currentUser.role !== 'admin') {
      setMsg($('cfgErr'), 'err', 'Administrator access is required for this page.');
      return;
    }
    if (!authState.mfaConfigured) {
      setMsg($('cfgErr'), 'err', 'MFA_KEY is not configured on the server; Org Configure stays locked until MFA is configured.');
      return;
    }
    if (authState.mfaEnrollmentRequired || !authState.mfaVerified) {
      const errEl = $('cfgErr');
      errEl.className = 'status show err';
      errEl.replaceChildren(
        document.createTextNode('Administrator accounts must enroll two-factor authentication (TOTP) before accessing org configuration. '),
        Object.assign(document.createElement('a'), { href: '/account.html#mfa', textContent: 'Set up TOTP MFA on Account →' }),
      );
      return;
    }

    cfgReady = true;
    setControlsEnabled(true);
    await refreshSettings({ resetTail: true });
    await refreshSerialLedger();
    await refreshOrgSettings();
  } catch (err) {
    setMsg($('cfgErr'), 'err', err.message || 'Failed to initialize Org Configure.');
  }
}

void init();
