import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import {
  DEFAULT_AGENT_SCOPES,
  formatAdminApiError,
  formatInviteStatus,
  parseApiResponse,
  validateCreateInviteInput,
} from '/admin/admin-logic.js';
import {
  CONFIGURABLE_STAGE_ROLES,
  shouldShowCrewRosterCard,
  validateCrewListInput,
  validateMelCalendarInput,
  validateStageRolesInput,
  validateVoidSerialInput,
  validateWorkspaceTimeZoneInput,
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
  const allowedRoles =
    Array.isArray(data?.stageRoles?.allowedRoles) && data.stageRoles.allowedRoles.length
      ? data.stageRoles.allowedRoles
      : CONFIGURABLE_STAGE_ROLES;
  const roleLabels = data?.stageRoles?.roleLabels || {};
  const labelFor = (r) => roleLabels[r] || r;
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
    for (const role of allowedRoles) {
      const lbl = document.createElement('label');
      lbl.className = 'check';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = role;
      box.checked = item.effectiveRoles.includes(role);
      box.disabled = !cfgReady;
      boxes.set(role, box);
      const span = document.createElement('span');
      span.textContent = labelFor(role);
      lbl.append(box, span);
      rolesWrap.append(lbl);
    }
    rolesTd.append(rolesWrap);

    const policyText = item.hasOverride
      ? `Override (default: ${item.defaultRoles.map(labelFor).join(', ')})`
      : `Default (${item.defaultRoles.map(labelFor).join(', ')})`;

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
      const picked = allowedRoles.filter((r) => boxes.get(r)?.checked);
      void saveStageRoleOverride({
        formId: item.formId,
        stageId: item.stageId,
        roles: picked,
        allowedRoles,
        buttons: [saveBtn, resetBtn],
      });
    });
    resetBtn.addEventListener('click', () => {
      void saveStageRoleOverride({
        formId: item.formId,
        stageId: item.stageId,
        roles: null,
        allowedRoles,
        buttons: [saveBtn, resetBtn],
      });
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

async function saveStageRoleOverride({ formId, stageId, roles, allowedRoles = CONFIGURABLE_STAGE_ROLES, buttons = [] }) {
  setMsg($('stageRolesMsg'), '', '');
  if (!cfgReady) return;
  let payload;
  if (roles === null) {
    payload = { formId, stageId, roles: null };
  } else {
    const check = validateStageRolesInput(roles, allowedRoles);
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
    renderLabelSettings(parsed.data.labels);
    renderTimeZoneSettings(parsed.data.timezone);
    return true;
  } catch (err) {
    if (!err.authRequired) {
      setMsg($('cfgErr'), 'err', err.message || 'Could not load maintenance & form configuration.');
    }
    return false;
  }
}

let cfgPlan = 'team';
let cfgCurrentUser = null;
const EXTRA_CONTROL_IDS = [
  'workspaceTimeZone',
  'useBrowserTimeZoneBtn',
  'saveWorkspaceTimeZoneBtn',
  'lblBatchEyebrow',
  'lblBatchTitle',
  'lblBatchDesc',
  'saveLabelsBtn',
  'quickAgentPromptBtn',
  'invLabel',
  'invUser',
  'invTtl',
  'createInviteBtn',
  'tName',
  'tUser',
  'tExpires',
  'createTokenBtn',
  'verifyAuditBtn',
];

function setExtraControlsEnabled(enabled) {
  for (const id of EXTRA_CONTROL_IDS) {
    if ($(id)) $(id).disabled = !enabled;
  }
  for (const box of document.querySelectorAll('#invScopes input[type="checkbox"], #tScopes input[type="checkbox"]')) {
    box.disabled = !enabled;
  }
}

function checkedValues(containerId) {
  return [...document.querySelectorAll(`#${containerId} input[type="checkbox"]:checked`)].map((b) => b.value);
}

function formatDateCell(iso, fallback = '—') {
  if (!iso) return fallback;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? fallback : d.toLocaleString();
}

function renderLabelSettings(labels) {
  if ($('lblBatchEyebrow')) $('lblBatchEyebrow').value = labels?.batchEyebrow || '';
  if ($('lblBatchTitle')) $('lblBatchTitle').value = labels?.batchTitle || '';
  if ($('lblBatchDesc')) $('lblBatchDesc').value = labels?.batchDescription || '';
}

function renderTimeZoneSettings(tz) {
  if ($('workspaceTimeZone')) $('workspaceTimeZone').value = tz?.timeZone || '';
  if ($('workspaceTimeZoneEffective')) {
    const eff = tz?.effectiveTimeZone || 'UTC';
    const src =
      tz?.source === 'admin'
        ? 'workspace setting'
        : tz?.source === 'env'
          ? 'DEFAULT_TIMEZONE env'
          : 'UTC default';
    $('workspaceTimeZoneEffective').textContent = `Effective default for API/agent-created batches: ${eff} (${src}).`;
  }
}

function populateUserSelects(users, currentUser) {
  const list = Array.isArray(users) && users.length ? users : currentUser ? [currentUser] : [];
  const active = list.filter((u) => u && u.active !== false);
  const source = active.length ? active : list;
  for (const selId of ['invUser', 'tUser']) {
    const sel = $(selId);
    if (!sel) continue;
    const prev = sel.value;
    sel.replaceChildren();
    for (const u of source) {
      const text = cfgPlan === 'solo' ? u.displayName || u.email : `${u.displayName || u.email} (${u.role})`;
      sel.append(Object.assign(document.createElement('option'), { value: String(u.id), textContent: text }));
    }
    if (prev && [...sel.options].some((o) => o.value === prev)) {
      sel.value = prev;
    } else if (currentUser && [...sel.options].some((o) => o.value === String(currentUser.id))) {
      sel.value = String(currentUser.id);
    }
  }
}

function showInviteReveal(data) {
  $('invitePromptText').value = data?.agent_prompt || '';
  $('inviteCurlText').textContent = data?.curl_example || '';
  const ttlMin = data?.invite?.expiresAt
    ? Math.max(1, Math.round((new Date(data.invite.expiresAt).getTime() - Date.now()) / 60000))
    : 15;
  $('inviteRevealMeta').textContent = `Expires in ~${ttlMin}m`;
  $('inviteReveal').hidden = false;
}

function renderInvites(invites) {
  const body = $('invitesBody');
  body.replaceChildren();
  if (!invites?.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'hint';
    td.textContent = 'No agent invites generated yet.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const inv of invites) {
    const tr = document.createElement('tr');
    const st = formatInviteStatus(inv);
    const actTd = document.createElement('td');
    if (st.status === 'pending') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'danger small';
      btn.textContent = 'Revoke';
      btn.addEventListener('click', () => revokeInvite(inv, btn));
      actTd.append(btn);
    } else {
      const span = document.createElement('span');
      span.className = 'hint';
      span.textContent = '—';
      actTd.append(span);
    }
    const scopesText = Array.isArray(inv.scopes) ? inv.scopes.join(', ') : '';
    const userLabel = inv.targetUserDisplayName || inv.targetUserEmail || (inv.targetUserId ? `#${inv.targetUserId}` : '—');
    tr.append(
      cell(inv.label || 'AI Agent'),
      cell(userLabel),
      cell(scopesText),
      cell(formatDateCell(inv.expiresAt)),
      pillCell(st.label, st.kind),
      actTd,
    );
    body.append(tr);
  }
}

function renderTokens(tokens) {
  const body = $('tokensBody');
  body.replaceChildren();
  if (!tokens?.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'hint';
    td.textContent = 'No API tokens created yet.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const tok of tokens) {
    const tr = document.createElement('tr');
    const expired = tok.expiresAt && new Date(tok.expiresAt).getTime() <= Date.now();
    const statusLabel = tok.revokedAt ? 'Revoked' : expired ? 'Expired' : 'Active';
    const statusKind = tok.revokedAt ? 'red' : expired ? '' : 'green';
    const actTd = document.createElement('td');
    if (!tok.revokedAt) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'danger small';
      btn.textContent = 'Revoke';
      btn.addEventListener('click', () => revokeToken(tok, btn));
      actTd.append(btn);
    } else {
      const span = document.createElement('span');
      span.className = 'hint';
      span.textContent = '—';
      actTd.append(span);
    }
    const userLabel = tok.userDisplayName || tok.userEmail || (tok.userId ? `#${tok.userId}` : '—');
    tr.append(
      cell(tok.name || `#${tok.id}`),
      cell(userLabel),
      cell(Array.isArray(tok.scopes) ? tok.scopes.join(', ') : ''),
      cell(formatDateCell(tok.expiresAt, 'Never')),
      pillCell(statusLabel, statusKind),
      actTd,
    );
    body.append(tr);
  }
}

async function copyTextToClipboard(text, statusEl, okMessage, fallbackEl) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      setMsg(statusEl, 'ok', okMessage);
      return;
    }
  } catch {
    // Fall back to selecting the field below.
  }
  if (fallbackEl && typeof fallbackEl.select === 'function') {
    fallbackEl.focus();
    fallbackEl.select();
  }
  setMsg(statusEl, 'ok', 'Select and copy the revealed text.');
}

async function refreshUsersForSelects() {
  try {
    const res = await authFetch('/api/admin/users');
    const parsed = await parseApiResponse(res);
    if (parsed.ok && parsed.isJson && Array.isArray(parsed.data?.users)) {
      populateUserSelects(parsed.data.users, cfgCurrentUser);
      return true;
    }
  } catch {
    // Fall back to current user option on error.
  }
  populateUserSelects([], cfgCurrentUser);
  return false;
}

async function refreshInvites() {
  try {
    const res = await authFetch('/api/admin/agent-invites');
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !Array.isArray(parsed.data?.invites)) {
      setMsg($('inviteMsg'), 'err', formatAdminApiError(parsed, 'Could not load agent invites'));
      return false;
    }
    renderInvites(parsed.data.invites);
    return true;
  } catch (err) {
    if (!err.authRequired) setMsg($('inviteMsg'), 'err', err.message || 'Could not load agent invites');
    return false;
  }
}

async function refreshTokens() {
  try {
    const res = await authFetch('/api/admin/tokens');
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !Array.isArray(parsed.data?.tokens)) {
      setMsg($('tokenMsg'), 'err', formatAdminApiError(parsed, 'Could not load API tokens'));
      return false;
    }
    renderTokens(parsed.data.tokens);
    return true;
  } catch (err) {
    if (!err.authRequired) setMsg($('tokenMsg'), 'err', err.message || 'Could not load API tokens');
    return false;
  }
}

async function revokeInvite(inv, btn) {
  if (!cfgReady) return;
  setMsg($('inviteMsg'), '', '');
  btn.disabled = true;
  try {
    const res = await authFetch(`/api/admin/agent-invites/${inv.id}`, { method: 'DELETE' });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok) {
      setMsg($('inviteMsg'), 'err', formatAdminApiError(parsed, 'Could not revoke agent invite'), { scroll: true });
      return;
    }
    setMsg($('inviteMsg'), 'ok', `Revoked agent invite "${inv.label || inv.id}".`);
    await refreshInvites();
  } catch (err) {
    if (!err.authRequired) setMsg($('inviteMsg'), 'err', err.message || 'Could not revoke agent invite', { scroll: true });
  } finally {
    if (cfgReady) btn.disabled = false;
  }
}

async function revokeToken(tok, btn) {
  if (!cfgReady) return;
  setMsg($('tokenMsg'), '', '');
  btn.disabled = true;
  try {
    const res = await authFetch(`/api/admin/tokens/${tok.id}/revoke`, { method: 'POST' });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok) {
      setMsg($('tokenMsg'), 'err', formatAdminApiError(parsed, 'Could not revoke token'), { scroll: true });
      return;
    }
    setMsg($('tokenMsg'), 'ok', `Revoked token "${tok.name || tok.id}".`);
    await refreshTokens();
  } catch (err) {
    if (!err.authRequired) setMsg($('tokenMsg'), 'err', err.message || 'Could not revoke token', { scroll: true });
  } finally {
    if (cfgReady) btn.disabled = false;
  }
}

async function verifyAuditChain() {
  setMsg($('auditVerifyMsg'), '', '');
  try {
    const res = await authFetch('/api/audit/verify');
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson) {
      setMsg($('auditVerifyMsg'), 'err', formatAdminApiError(parsed, 'Could not verify audit chain'));
      return false;
    }
    const d = parsed.data;
    const verifiedCount = d.checked ?? d.total ?? 0;
    if (d.ok) {
      setMsg($('auditVerifyMsg'), 'ok', `Audit chain intact (${verifiedCount} verified entries).`);
    } else {
      setMsg($('auditVerifyMsg'), 'err', `Audit chain verification reported an error at entry ${d.brokenAt?.id ?? d.brokenAtId ?? 'unknown'}.`);
    }
    if ($('auditVerifySummary')) {
      $('auditVerifySummary').textContent = `Checked ${verifiedCount} entries; head hash: ${d.headHash ? String(d.headHash).slice(0, 16) + '…' : 'empty'}.`;
    }
    return true;
  } catch (err) {
    if (!err.authRequired) setMsg($('auditVerifyMsg'), 'err', err.message || 'Could not verify audit chain');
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

$('workspaceTimeZone')?.addEventListener('input', () => clearFieldInvalid('workspaceTimeZone'));

$('useBrowserTimeZoneBtn')?.addEventListener('click', () => {
  if (!cfgReady) return;
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (browserTz && $('workspaceTimeZone')) {
    $('workspaceTimeZone').value = browserTz;
    clearFieldInvalid('workspaceTimeZone');
  }
});

$('workspaceTimeZoneForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('workspaceTimeZoneMsg'), '', '');
  clearFieldInvalid('workspaceTimeZone');
  if (!cfgReady) {
    setMsg($('workspaceTimeZoneMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }
  const check = validateWorkspaceTimeZoneInput($('workspaceTimeZone').value);
  if (!check.ok) {
    markFieldInvalid(check.field || 'workspaceTimeZone');
    setMsg($('workspaceTimeZoneMsg'), 'err', check.message, { scroll: true });
    return;
  }
  const btn = $('saveWorkspaceTimeZoneBtn');
  btn.disabled = true;
  try {
    const res = await authFetch('/api/admin/org-settings/timezone', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.timezone) {
      setMsg($('workspaceTimeZoneMsg'), 'err', formatAdminApiError(parsed, 'Could not save default time zone'), { scroll: true });
      return;
    }
    renderTimeZoneSettings(parsed.data.timezone);
    const saved = parsed.data.timezone;
    setMsg(
      $('workspaceTimeZoneMsg'),
      'ok',
      saved.timeZone
        ? `Saved workspace default time zone: ${saved.timeZone}.`
        : `Cleared workspace time zone override (effective default: ${saved.effectiveTimeZone}).`,
      { scroll: true },
    );
  } catch (err) {
    if (!err.authRequired) setMsg($('workspaceTimeZoneMsg'), 'err', err.message || 'Could not save default time zone', { scroll: true });
  } finally {
    if (cfgReady) btn.disabled = false;
  }
});

$('workspaceLabelsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('labelsMsg'), '', '');
  if (!cfgReady) {
    setMsg($('labelsMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }
  const btn = $('saveLabelsBtn');
  btn.disabled = true;
  try {
    const res = await authFetch('/api/admin/org-settings/labels', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        batchEyebrow: $('lblBatchEyebrow').value,
        batchTitle: $('lblBatchTitle').value,
        batchDescription: $('lblBatchDesc').value,
      }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.labels) {
      setMsg($('labelsMsg'), 'err', formatAdminApiError(parsed, 'Could not save workspace labels'), { scroll: true });
      return;
    }
    renderLabelSettings(parsed.data.labels);
    setMsg($('labelsMsg'), 'ok', 'Workspace labels saved. Reload or return home to see updated card wording.', { scroll: true });
  } catch (err) {
    if (!err.authRequired) setMsg($('labelsMsg'), 'err', err.message || 'Could not save workspace labels', { scroll: true });
  } finally {
    if (cfgReady) btn.disabled = false;
  }
});

$('quickAgentPromptBtn').addEventListener('click', async () => {
  setMsg($('inviteMsg'), '', '');
  if (!cfgReady || !cfgCurrentUser) {
    setMsg($('inviteMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }
  const btn = $('quickAgentPromptBtn');
  btn.disabled = true;
  try {
    const targetUserId = Number($('invUser').value || cfgCurrentUser.id);
    const res = await authFetch('/api/admin/agent-invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Quick AI Agent',
        userId: targetUserId,
        ttlMinutes: 15,
        scopes: [...DEFAULT_AGENT_SCOPES],
      }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.agent_prompt) {
      setMsg($('inviteMsg'), 'err', formatAdminApiError(parsed, 'Could not create quick agent prompt'), { scroll: true });
      return;
    }
    showInviteReveal(parsed.data);
    setMsg($('inviteMsg'), 'ok', 'Quick agent onboarding prompt generated. Paste it into your AI assistant.', { scroll: true });
    await refreshInvites();
  } catch (err) {
    if (!err.authRequired) setMsg($('inviteMsg'), 'err', err.message || 'Could not create quick agent prompt', { scroll: true });
  } finally {
    if (cfgReady) btn.disabled = false;
  }
});

$('createInviteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('inviteMsg'), '', '');
  clearFieldInvalid('invLabel');
  clearFieldInvalid('invUser');
  clearFieldInvalid('invTtl');
  clearFieldInvalid('invScopes');
  if (!cfgReady) {
    setMsg($('inviteMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }
  const userIdVal = $('invUser').value || (cfgCurrentUser ? String(cfgCurrentUser.id) : '');
  const check = validateCreateInviteInput({
    label: $('invLabel').value,
    userId: userIdVal,
    ttlMinutes: $('invTtl').value,
    scopes: checkedValues('invScopes'),
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('inviteMsg'), 'err', check.message, { scroll: true });
    return;
  }
  const btn = $('createInviteBtn');
  btn.disabled = true;
  try {
    const res = await authFetch('/api/admin/agent-invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.agent_prompt) {
      setMsg($('inviteMsg'), 'err', formatAdminApiError(parsed, 'Could not generate agent prompt'), { scroll: true });
      return;
    }
    showInviteReveal(parsed.data);
    setMsg($('inviteMsg'), 'ok', `Agent onboarding prompt generated for "${check.value.label}".`, { scroll: true });
    await refreshInvites();
  } catch (err) {
    if (!err.authRequired) setMsg($('inviteMsg'), 'err', err.message || 'Could not generate agent prompt', { scroll: true });
  } finally {
    if (cfgReady) btn.disabled = false;
  }
});

$('copyInvitePromptBtn').addEventListener('click', () => {
  void copyTextToClipboard($('invitePromptText').value, $('inviteMsg'), 'Copied agent prompt to clipboard.', $('invitePromptText'));
});

$('copyInviteCurlBtn').addEventListener('click', () => {
  void copyTextToClipboard($('inviteCurlText').textContent, $('inviteMsg'), 'Copied bootstrap command to clipboard.');
});

$('createTokenForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('tokenMsg'), '', '');
  clearFieldInvalid('tName');
  clearFieldInvalid('tUser');
  clearFieldInvalid('tExpires');
  clearFieldInvalid('tScopes');
  if (!cfgReady) {
    setMsg($('tokenMsg'), 'err', 'Configuration controls are still initializing or locked.', { scroll: true });
    return;
  }
  const name = $('tName').value.trim();
  const userId = Number($('tUser').value || cfgCurrentUser?.id);
  const scopes = checkedValues('tScopes');
  const expRaw = $('tExpires').value.trim();
  const expiresInDays = expRaw ? Number(expRaw) : null;
  if (!name) {
    markFieldInvalid('tName');
    setMsg($('tokenMsg'), 'err', 'Enter a token name.', { scroll: true });
    return;
  }
  if (!Number.isInteger(userId) || userId <= 0) {
    markFieldInvalid('tUser');
    setMsg($('tokenMsg'), 'err', 'Select an active user for the token.', { scroll: true });
    return;
  }
  if (!scopes.length) {
    markFieldInvalid('tScopes');
    setMsg($('tokenMsg'), 'err', 'Select at least one allowed scope.', { scroll: true });
    return;
  }
  if (expiresInDays !== null && (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 3650)) {
    markFieldInvalid('tExpires');
    setMsg($('tokenMsg'), 'err', 'Expiry must be 1–3650 days (or blank for never).', { scroll: true });
    return;
  }

  const btn = $('createTokenBtn');
  btn.disabled = true;
  try {
    const res = await authFetch('/api/admin/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, userId, scopes, ...(expiresInDays ? { expiresInDays } : {}) }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.token) {
      setMsg($('tokenMsg'), 'err', formatAdminApiError(parsed, 'Could not create API token'), { scroll: true });
      return;
    }
    $('tokenPlaintext').textContent = parsed.data.token;
    $('tokenReveal').hidden = false;
    $('tName').value = '';
    setMsg($('tokenMsg'), 'ok', `Created API token "${name}". Copy it now — it will not be shown again.`, { scroll: true });
    await refreshTokens();
  } catch (err) {
    if (!err.authRequired) setMsg($('tokenMsg'), 'err', err.message || 'Could not create API token', { scroll: true });
  } finally {
    if (cfgReady) btn.disabled = false;
  }
});

$('copyTokenBtn').addEventListener('click', () => {
  void copyTextToClipboard($('tokenPlaintext').textContent, $('tokenMsg'), 'Copied API token to clipboard.');
});

$('verifyAuditBtn').addEventListener('click', () => {
  if (!cfgReady) return;
  void verifyAuditChain();
});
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
    const isSolo = authState.plan === 'solo';
    cfgPlan = authState.plan || 'team';
    cfgCurrentUser = currentUser;
    renderNav(currentUser);
    if (!isSolo && currentUser.role !== 'admin') {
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

    if ($('crewListCard')) $('crewListCard').hidden = !shouldShowCrewRosterCard(authState);
    if (isSolo) {
      if ($('stageRolesCard')) $('stageRolesCard').hidden = true;
      if ($('invUserWrap')) $('invUserWrap').hidden = true;
      if ($('tUserWrap')) $('tUserWrap').hidden = true;
    }
    cfgReady = true;
    setControlsEnabled(true);
    setExtraControlsEnabled(true);
    await Promise.all([
      refreshVaultDirectory(),
      refreshSerialLedger(),
      refreshOrgSettings(),
      isSolo ? Promise.resolve(populateUserSelects([currentUser], currentUser)) : refreshUsersForSelects(),
      refreshInvites(),
      refreshTokens(),
      verifyAuditChain(),
    ]);
  } catch (err) {
    setMsg($('cfgErr'), 'err', err.message || 'Failed to initialize Org Configure.');
  }
}

void init();
