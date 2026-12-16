import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import { formatAdminApiError, parseApiResponse } from '/admin/admin-logic.js';
import {
  CONFIGURABLE_STAGE_ROLES,
  validateCrewListInput,
  validateMelCalendarInput,
  validateStageRolesInput,
  validateVoidSerialInput,
} from '/configure/configure-logic.js';

/** Human label for a serial ledger status (#68). */
function serialStatusLabel(status) {
  if (status === 'issued') return 'Issued';
  if (status === 'void') return 'Void';
  return String(status || '—');
}

const $ = (id) => document.getElementById(id);

const ALL_CONTROLS = [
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

function renderVaultDirectory(vault) {
  const body = $('vaultFormsSummaryBody');
  body.replaceChildren();
  const configured = (vault?.catalog || []).filter((f) => f.status === 'configured');
  if (!configured.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'hint';
    td.textContent = 'No configured forms found.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const f of configured) {
    const tr = document.createElement('tr');
    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    const a = document.createElement('a');
    a.href = `/vault/form.html?form=${encodeURIComponent(f.id)}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'secondary small';
    btn.textContent = 'Manage Serials →';
    a.append(btn);
    actTd.append(a);

    tr.append(
      cell(f.title),
      pillCell(f.active ? 'Active' : 'Inactive', f.active ? 'green' : ''),
      cell(f.serialSummary || 'Unserialized'),
      actTd,
    );
    body.append(tr);
  }
}

function renderLedgerScopeFilter(scopes) {
  const sel = $('ledgerScopeFilter');
  const prev = sel.value;
  sel.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: 'All scopes' }));
  for (const s of scopes || []) {
    const label = s.formId
      ? `${s.formId} · ${s.lineKey || s.scope}${s.label && s.label !== s.lineKey ? ` (${s.label})` : ''} (${s.issuedCount + s.voidCount})`
      : `${s.scope}${s.isDocumentScope ? ' (Batch DA)' : ''} (${s.issuedCount + s.voidCount})`;
    sel.append(Object.assign(document.createElement('option'), { value: s.scope, textContent: label }));
  }
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
}

function renderLedgerRows(serials) {
  const body = $('serialLedgerBody');
  body.replaceChildren();
  if (!serials.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'hint';
    td.textContent = 'No serials match these filters yet.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const s of serials) {
    const tr = document.createElement('tr');
    const recTd = document.createElement('td');
    if (s.submissionId != null) {
      const a = document.createElement('a');
      a.href = `/records/?serial=${encodeURIComponent(s.formatted)}`;
      a.textContent = `${s.submissionFormId || 'record'} #${s.submissionId}${s.submissionTail ? ` (${s.submissionTail})` : ''}`;
      recTd.append(a);
    } else if (s.batchId != null) {
      recTd.textContent = `Batch #${s.batchId}: ${s.batchDocumentFilename || `doc #${s.batchDocumentId}`}`;
    } else {
      recTd.className = 'hint';
      recTd.textContent = '—';
    }

    const voidTd = document.createElement('td');
    if (s.status === 'void') {
      voidTd.textContent = [s.voidReason || 'Voided', s.voidedByName ? `by ${s.voidedByName}` : ''].filter(Boolean).join(' · ');
    } else {
      voidTd.className = 'hint';
      voidTd.textContent = '—';
    }

    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    if (s.status === 'issued') {
      const voidBtn = document.createElement('button');
      voidBtn.type = 'button';
      voidBtn.className = 'danger small';
      voidBtn.textContent = 'Void';
      voidBtn.addEventListener('click', () => openVoidModal(s, voidBtn));
      actTd.append(voidBtn);
    } else {
      const span = document.createElement('span');
      span.className = 'hint';
      span.textContent = 'Voided';
      actTd.append(span);
    }

    tr.append(
      cell(s.formatted, 'mono'),
      cell(s.scope, 'mono'),
      pillCell(serialStatusLabel(s.status), s.status === 'issued' ? 'green' : 'red'),
      cell(s.issuedAt ? new Date(s.issuedAt).toLocaleString() : '—'),
      recTd,
      voidTd,
      actTd,
    );
    body.append(tr);
  }
}

async function refreshVaultDirectory() {
  try {
    const res = await authFetch('/api/admin/vault');
    const parsed = await parseApiResponse(res);
    if (parsed.ok && parsed.isJson && parsed.data?.catalog) {
      renderVaultDirectory(parsed.data);
    }
  } catch {
    // Non-fatal if vault directory couldn't load; ledger & org settings still load.
  }
}

async function refreshSerialLedger() {
  try {
    const params = new URLSearchParams();
    if ($('ledgerScopeFilter').value) params.set('scope', $('ledgerScopeFilter').value);
    if ($('ledgerStatusFilter').value) params.set('status', $('ledgerStatusFilter').value);
    if ($('ledgerQuery').value.trim()) params.set('q', $('ledgerQuery').value.trim());
    params.set('limit', '100');

    const res = await authFetch(`/api/admin/serials?${params.toString()}`);
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !Array.isArray(parsed.data?.serials)) {
      setMsg($('ledgerMsg'), 'err', formatAdminApiError(parsed, 'Could not load serial ledger'));
      return false;
    }
    renderLedgerScopeFilter(parsed.data.scopes);
    renderLedgerRows(parsed.data.serials);
    return true;
  } catch (err) {
    if (!err.authRequired) {
      setMsg($('ledgerMsg'), 'err', err.message || 'Could not load serial ledger.');
    }
    return false;
  }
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
  const dlg = $('voidSerialModal');
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
  $('voidReason').focus?.();
}

function closeVoidModal({ restoreFocus = true } = {}) {
  const prev = voidModalState?.triggerEl;
  voidModalState = null;
  const dlg = $('voidSerialModal');
  if (typeof dlg.close === 'function') {
    if (dlg.open) dlg.close();
  } else {
    dlg.removeAttribute('open');
  }
  $('voidModalForm').reset();
  clearFieldInvalid('voidReason');
  setMsg($('voidModalMsg'), '', '');
  if (restoreFocus) prev?.focus?.();
}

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

// Synchronously register all listeners before async init().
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
$('voidSerialModal').addEventListener('cancel', (e) => {
  e.preventDefault();
  if (voidModalState && !voidModalState.busy) closeVoidModal();
});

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
    if (!authState.mfaConfigured && !authState.adminMfaWaived) {
      setMsg($('cfgErr'), 'err', 'MFA_KEY is not configured on the server; Org Configure stays locked until MFA is configured.');
      return;
    }
    if (!authState.adminMfaWaived && (authState.mfaEnrollmentRequired || !authState.mfaVerified)) {
      const errEl = $('cfgErr');
      errEl.className = 'status show err';
      errEl.replaceChildren(
        document.createTextNode('Administrator accounts must enroll two-factor authentication (email code, passkey, or authenticator app) before accessing org configuration. '),
        Object.assign(document.createElement('a'), { href: '/account.html#mfa', textContent: 'Set up 2FA on Account →' }),
      );
      return;
    }

    cfgReady = true;
    setControlsEnabled(true);
    await Promise.all([refreshVaultDirectory(), refreshSerialLedger(), refreshOrgSettings()]);
  } catch (err) {
    setMsg($('cfgErr'), 'err', err.message || 'Failed to initialize Org Configure.');
  }
}

void init();
