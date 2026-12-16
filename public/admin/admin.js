import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import {
  DEFAULT_AGENT_SCOPES,
  formatAdminApiError,
  formatInviteStatus,
  formatUserMfaBadges,
  parseApiResponse,
  validateAdminResetMfaInput,
  validateCreateInviteInput,
  validateCreateUserInput,
  validateResetPasswordInput,
  validateResetPinInput,
  validateSelfRegistrationSettingsInput,
} from '/admin/admin-logic.js';
import { getPasskeyAssertion, isWebAuthnSupported } from '/webauthn.js';

const $ = (id) => document.getElementById(id);
const CREATE_USER_FIELDS = ['uEmail', 'uName', 'uRole', 'uPassword', 'uPin'];

let adminReady = false;
let currentActorUser = null;
let scopesRendered = false;
let inviteScopesRendered = false;
let modalState = null;

function setMsg(el, kind, text, { scroll = false } = {}) {
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  if (kind === 'err') el.setAttribute('role', 'alert');
  else if (kind === 'ok') el.setAttribute('role', 'status');
  el.textContent = text;
  if (scroll && kind && text) {
    el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }
}

function setAdminControlsEnabled(enabled) {
  $('createUserBtn').disabled = !enabled;
  $('selfRegEnabled').disabled = !enabled;
  $('selfRegDefaultRole').disabled = !enabled;
  $('saveSelfRegBtn').disabled = !enabled;
  $('quickAgentPromptBtn').disabled = !enabled;
  $('createInviteBtn').disabled = !enabled;
  $('createTokenBtn').disabled = !enabled;
  $('verifyAuditBtn').disabled = !enabled;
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

const ACTOR_METHOD_LABELS = { email: 'Email 6-digit code', totp: 'Authenticator (TOTP)', passkey: 'Passkey' };

function syncActorMfaResetControls() {
  const sel = $('modalActorMfaMethod');
  if (!sel) return;
  const method = sel.value;
  $('modalSendActorEmailWrap').hidden = method !== 'email';
  $('modalActorMfaCodeWrap').hidden = method === 'passkey';
}

function openAdminModal(mode, user, triggerEl = null) {
  modalState = { mode, user, triggerEl, busy: false };
  $('adminModalForm').reset();
  for (const id of ['modalPassword', 'modalPin', 'modalMfaReason', 'modalActorPassword', 'modalActorMfaCode']) {
    clearFieldInvalid(id);
  }
  setMsg($('adminModalMsg'), '', '');

  const isPw = mode === 'password';
  const isPin = mode === 'pin';
  const isMfaReset = mode === 'mfa-reset';

  $('modalPwGroup').hidden = !isPw;
  $('modalPinGroup').hidden = !isPin;
  $('modalMfaResetGroup').hidden = !isMfaReset;
  $('adminModalClearPinBtn').hidden = !isPin;
  $('adminModalSubmitBtn').disabled = false;
  $('adminModalClearPinBtn').disabled = false;

  if (isPw) {
    $('adminModalMicro').textContent = 'Credential Reset';
    $('adminModalTitle').textContent = `Reset password for ${user.displayName}`;
    $('adminModalDesc').textContent = `Enter a new password (10+ characters) for ${user.email}. Active sessions for this user will be revoked.`;
    $('adminModalSubmitBtn').textContent = 'Save password';
  } else if (isPin) {
    $('adminModalMicro').textContent = 'Signing PIN Control';
    $('adminModalTitle').textContent = `Reset signing PIN for ${user.displayName}`;
    $('adminModalDesc').textContent = `Enter a new 4–8 digit signing PIN for ${user.email}, or choose Clear PIN to remove their existing PIN.`;
    $('adminModalSubmitBtn').textContent = 'Save PIN';
  } else {
    $('adminModalMicro').textContent = 'Audited 2FA Recovery';
    $('adminModalTitle').textContent = `Reset 2FA for ${user.displayName}`;
    $('adminModalDesc').textContent = `Clears all enrolled 2FA methods, passkeys, recovery codes, sessions, and API tokens for ${user.email} while preserving their ${user.role} role. They will re-enroll 2FA on next sign-in.`;
    $('adminModalSubmitBtn').textContent = 'Reset 2FA';

    const methods = (currentActorUser?.mfaMethods || ['totp']).filter((m) => m !== 'passkey' || isWebAuthnSupported());
    const sel = $('modalActorMfaMethod');
    sel.replaceChildren();
    for (const m of methods.length ? methods : currentActorUser?.mfaMethods || ['totp']) {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = ACTOR_METHOD_LABELS[m] || m;
      sel.append(opt);
    }
    syncActorMfaResetControls();
  }

  const dlg = $('adminModal');
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
  $(isPw ? 'modalPassword' : isPin ? 'modalPin' : 'modalMfaReason').focus?.();
}

function closeAdminModal({ restoreFocus = true } = {}) {
  const prev = modalState?.triggerEl;
  modalState = null;
  const dlg = $('adminModal');
  if (typeof dlg.close === 'function') {
    if (dlg.open) dlg.close();
  } else {
    dlg.removeAttribute('open');
  }
  $('adminModalForm').reset();
  for (const id of ['modalPassword', 'modalPin', 'modalMfaReason', 'modalActorPassword', 'modalActorMfaCode']) {
    clearFieldInvalid(id);
  }
  setMsg($('adminModalMsg'), '', '');
  if (restoreFocus) prev?.focus?.();
}

async function refreshAll() {
  try {
    const [uRes, tRes, sRes, iRes] = await Promise.all([
      authFetch('/api/admin/users'),
      authFetch('/api/admin/tokens'),
      authFetch('/api/admin/settings'),
      authFetch('/api/admin/agent-invites'),
    ]);
    const [uParsed, tParsed, sParsed, iParsed] = await Promise.all([
      parseApiResponse(uRes),
      parseApiResponse(tRes),
      parseApiResponse(sRes),
      parseApiResponse(iRes),
    ]);

    const errors = [];
    const usersOk = uParsed.ok && uParsed.isJson && Array.isArray(uParsed.data?.users);
    if (usersOk) {
      renderUsers(uParsed.data.users);
      renderTokenUsers(uParsed.data.users);
    } else {
      errors.push(`Users: ${formatAdminApiError(uParsed, 'Could not load users')}`);
    }

    const tokensOk =
      tParsed.ok &&
      tParsed.isJson &&
      Array.isArray(tParsed.data?.tokens) &&
      Array.isArray(tParsed.data?.scopes);
    if (tokensOk) {
      renderTokenScopes(tParsed.data.scopes, tParsed.data.defaultScopes || DEFAULT_AGENT_SCOPES);
      renderTokens(tParsed.data.tokens);
    } else {
      errors.push(`API tokens: ${formatAdminApiError(tParsed, 'Could not load API tokens')}`);
    }

    const settingsOk =
      sParsed.ok &&
      sParsed.isJson &&
      sParsed.data?.selfRegistration &&
      typeof sParsed.data.selfRegistration.enabled === 'boolean';
    if (settingsOk) {
      renderSelfRegSettings(sParsed.data.selfRegistration);
    } else {
      errors.push(`Settings: ${formatAdminApiError(sParsed, 'Could not load registration settings')}`);
    }

    const invitesOk =
      iParsed.ok &&
      iParsed.isJson &&
      Array.isArray(iParsed.data?.invites) &&
      Array.isArray(iParsed.data?.scopes);
    if (invitesOk) {
      renderInviteScopes(iParsed.data.scopes, iParsed.data.defaultScopes || DEFAULT_AGENT_SCOPES);
      renderInvites(iParsed.data.invites);
    } else {
      errors.push(`Agent invites: ${formatAdminApiError(iParsed, 'Could not load agent invites')}`);
    }

    if (errors.length) {
      setMsg($('adminErr'), 'err', errors.join('\n'));
      return false;
    }
    setMsg($('adminErr'), '', '');
    return true;
  } catch (err) {
    if (!err.authRequired) {
      setMsg($('adminErr'), 'err', err.message || 'Could not refresh admin data.');
    }
    return false;
  }
}

function renderSelfRegSettings(sr) {
  $('selfRegEnabled').checked = Boolean(sr.enabled);
  if (sr.defaultRole) $('selfRegDefaultRole').value = sr.defaultRole;
}

function renderUsers(users) {
  const body = $('usersBody');
  body.replaceChildren();
  for (const u of users) {
    const tr = document.createElement('tr');
    const roleSelect = document.createElement('select');
    roleSelect.setAttribute('aria-label', `Role for ${u.displayName || u.email}`);
    for (const r of ['pilot', 'mechanic', 'viewer', 'admin']) {
      const opt = document.createElement('option');
      opt.value = r;
      opt.textContent = r;
      opt.selected = u.role === r;
      roleSelect.append(opt);
    }
    roleSelect.addEventListener('change', () => patchUser(u.id, { role: roleSelect.value }));

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'secondary small';
    toggleBtn.textContent = u.active ? 'Deactivate' : 'Reactivate';
    toggleBtn.addEventListener('click', () => patchUser(u.id, { active: !u.active }));

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'secondary small';
    resetBtn.textContent = 'Reset pw';
    resetBtn.addEventListener('click', () => openAdminModal('password', u, resetBtn));

    const isPinLocked = u.pinLockedUntil && new Date(u.pinLockedUntil).getTime() > Date.now();
    const unlockPinBtn = document.createElement('button');
    unlockPinBtn.type = 'button';
    unlockPinBtn.className = 'secondary small';
    unlockPinBtn.textContent = 'Unlock PIN';
    unlockPinBtn.hidden = !isPinLocked;
    unlockPinBtn.addEventListener('click', () => postUserAction(u.id, 'unlock-pin', {}, `Unlocked PIN for ${u.email}.`));

    const resetPinBtn = document.createElement('button');
    resetPinBtn.type = 'button';
    resetPinBtn.className = 'secondary small';
    resetPinBtn.textContent = 'Reset PIN';
    resetPinBtn.addEventListener('click', () => openAdminModal('pin', u, resetPinBtn));

    const resetMfaBtn = document.createElement('button');
    resetMfaBtn.type = 'button';
    resetMfaBtn.className = 'secondary small';
    resetMfaBtn.textContent = 'Reset MFA';
    resetMfaBtn.hidden = !u.mfaEnabled || u.id === currentActorUser?.id;
    resetMfaBtn.addEventListener('click', () => openAdminModal('mfa-reset', u, resetMfaBtn));

    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    actTd.append(toggleBtn, resetBtn, unlockPinBtn, resetPinBtn, resetMfaBtn);

    const roleTd = document.createElement('td');
    roleTd.append(roleSelect);

    const mfaTd = document.createElement('td');
    const mfaWrap = document.createElement('div');
    mfaWrap.className = 'mfa-pill-list';
    for (const badge of formatUserMfaBadges(u)) {
      const span = document.createElement('span');
      span.className = badge.kind ? `pill ${badge.kind}` : 'pill';
      span.textContent = badge.label;
      mfaWrap.append(span);
    }
    mfaTd.append(mfaWrap);

    const pinLabel = isPinLocked ? 'Locked' : u.hasPin ? 'Set' : 'None';
    const pinKind = isPinLocked ? 'red' : u.hasPin ? 'green' : 'amber';

    tr.append(
      cell(u.displayName),
      cell(u.email, 'mono'),
      roleTd,
      pillCell(u.active ? 'Active' : 'Inactive', u.active ? 'green' : 'red'),
      mfaTd,
      pillCell(pinLabel, pinKind),
      cell(u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'Never', 'mono'),
      actTd,
    );
    body.append(tr);
  }
}

async function patchUser(id, patch, { okMessage = 'User updated.', announce = true } = {}) {
  setMsg($('userMsg'), '', '');
  try {
    const res = await authFetch(`/api/admin/users/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson) {
      const message = formatAdminApiError(parsed, 'Update failed');
      if (announce) setMsg($('userMsg'), 'err', message, { scroll: true });
      await refreshAll();
      return { ok: false, error: message };
    }
    if (announce) setMsg($('userMsg'), 'ok', okMessage, { scroll: true });
    await refreshAll();
    return { ok: true, data: parsed.data };
  } catch (err) {
    if (!err.authRequired) {
      if (announce) setMsg($('userMsg'), 'err', err.message, { scroll: true });
      return { ok: false, error: err.message };
    }
    return { ok: false, authRequired: true };
  }
}

async function postUserAction(id, action, payload, okMessage, { announce = true } = {}) {
  setMsg($('userMsg'), '', '');
  try {
    const res = await authFetch(`/api/admin/users/${id}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson) {
      const message = formatAdminApiError(parsed, 'Action failed');
      if (announce) setMsg($('userMsg'), 'err', message, { scroll: true });
      await refreshAll();
      return { ok: false, error: message };
    }
    if (announce) setMsg($('userMsg'), 'ok', okMessage, { scroll: true });
    await refreshAll();
    return { ok: true, data: parsed.data };
  } catch (err) {
    if (!err.authRequired) {
      if (announce) setMsg($('userMsg'), 'err', err.message, { scroll: true });
      return { ok: false, error: err.message };
    }
    return { ok: false, authRequired: true };
  }
}

function renderTokenScopes(scopes, defaults = DEFAULT_AGENT_SCOPES) {
  if (scopesRendered) return;
  scopesRendered = true;
  const wrap = $('tScopes');
  for (const s of scopes) {
    const lbl = document.createElement('label');
    lbl.className = 'check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = s;
    cb.defaultChecked = defaults.includes(s);
    cb.checked = cb.defaultChecked;
    const span = document.createElement('span');
    span.textContent = s;
    lbl.append(cb, span);
    wrap.append(lbl);
  }
}

function renderTokenUsers(users) {
  for (const id of ['tUser', 'invUser']) {
    const sel = $(id);
    if (!sel) continue;
    const prev = sel.value;
    sel.replaceChildren();
    for (const u of users.filter((x) => x.active)) {
      const opt = document.createElement('option');
      opt.value = String(u.id);
      opt.textContent = `${u.displayName} (${u.email})`;
      sel.append(opt);
    }
    if (prev) sel.value = prev;
  }
}

function renderInviteScopes(scopes, defaults = DEFAULT_AGENT_SCOPES) {
  if (inviteScopesRendered) return;
  inviteScopesRendered = true;
  const wrap = $('invScopes');
  for (const s of scopes) {
    const lbl = document.createElement('label');
    lbl.className = 'check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = s;
    cb.defaultChecked = defaults.includes(s);
    cb.checked = cb.defaultChecked;
    const span = document.createElement('span');
    span.textContent = s;
    lbl.append(cb, span);
    wrap.append(lbl);
  }
}

function renderInvites(invites) {
  const body = $('invitesBody');
  body.replaceChildren();
  const nowMs = Date.now();
  if (!invites.length) {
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
    const st = formatInviteStatus(inv, nowMs);

    let detail = `Expires ${new Date(inv.expiresAt).toLocaleString()}`;
    if (st.status === 'consumed') {
      detail = `Redeemed by ${inv.consumedAgentName || 'AI Agent'} (${inv.issuedTokenPrefix ? `${inv.issuedTokenPrefix}...` : 'token'}) at ${new Date(inv.consumedAt).toLocaleString()}`;
    } else if (st.status === 'revoked') {
      detail = `Revoked at ${new Date(inv.revokedAt).toLocaleString()}`;
    } else if (st.status === 'expired') {
      detail = `Expired at ${new Date(inv.expiresAt).toLocaleString()}`;
    }

    const actTd = document.createElement('td');
    if (st.status === 'pending') {
      const revBtn = document.createElement('button');
      revBtn.type = 'button';
      revBtn.className = 'secondary small';
      revBtn.textContent = 'Revoke';
      revBtn.addEventListener('click', async () => {
        setMsg($('inviteMsg'), '', '');
        try {
          const res = await authFetch(`/api/admin/agent-invites/${inv.id}`, { method: 'DELETE' });
          const parsed = await parseApiResponse(res);
          if (!parsed.ok || !parsed.isJson) {
            setMsg($('inviteMsg'), 'err', formatAdminApiError(parsed, 'Could not revoke invite'), { scroll: true });
            return;
          }
          setMsg($('inviteMsg'), 'ok', `Revoked invite ${inv.codePrefix}....`, { scroll: true });
          await refreshAll();
        } catch (err) {
          if (!err.authRequired) setMsg($('inviteMsg'), 'err', err.message, { scroll: true });
        }
      });
      actTd.append(revBtn);
    }

    tr.append(
      cell(inv.label),
      cell(`${inv.codePrefix}...`, 'mono'),
      cell((inv.scopes || []).join(', '), 'mono'),
      pillCell(st.label, st.kind),
      cell(detail),
      actTd,
    );
    body.append(tr);
  }
}

async function generateAgentInvite(payload) {
  setMsg($('inviteMsg'), '', '');
  const res = await authFetch('/api/admin/agent-invites', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const parsed = await parseApiResponse(res);
  if (!parsed.ok || !parsed.isJson || !parsed.data?.agent_prompt) {
    setMsg($('inviteMsg'), 'err', formatAdminApiError(parsed, 'Could not generate agent invite'), { scroll: true });
    return null;
  }
  const data = parsed.data;
  $('inviteRevealMeta').textContent = `Single-use invite (${data.invite.codePrefix}...) expires ${new Date(data.invite.expiresAt).toLocaleString()} — copy now:`;
  $('invitePromptText').value = data.agent_prompt;
  $('inviteCurlText').textContent = data.curl_example || '';
  $('inviteReveal').hidden = false;
  let copied = false;
  try {
    await navigator.clipboard?.writeText(data.agent_prompt);
    copied = Boolean(navigator.clipboard?.writeText);
  } catch {
    copied = false;
  }
  setMsg(
    $('inviteMsg'),
    'ok',
    copied
      ? 'Generated one-time agent setup prompt and copied it to your clipboard.'
      : 'Generated one-time agent setup prompt below — copy and paste it into your agent.',
    { scroll: true },
  );
  await refreshAll();
  return data;
}

function renderTokens(tokens) {
  const body = $('tokensBody');
  body.replaceChildren();
  for (const t of tokens) {
    const tr = document.createElement('tr');
    const expired = t.expiresAt && new Date(t.expiresAt).getTime() <= Date.now();
    const status = t.revokedAt ? 'Revoked' : expired ? 'Expired' : 'Active';

    const actTd = document.createElement('td');
    if (!t.revokedAt) {
      const revBtn = document.createElement('button');
      revBtn.type = 'button';
      revBtn.className = 'secondary small';
      revBtn.textContent = 'Revoke';
      revBtn.addEventListener('click', async () => {
        try {
          const res = await authFetch(`/api/admin/tokens/${t.id}/revoke`, { method: 'POST' });
          const parsed = await parseApiResponse(res);
          if (!parsed.ok || !parsed.isJson) {
            setMsg($('tokenMsg'), 'err', formatAdminApiError(parsed, 'Could not revoke token'), { scroll: true });
            return;
          }
          await refreshAll();
        } catch (err) {
          if (!err.authRequired) setMsg($('tokenMsg'), 'err', err.message, { scroll: true });
        }
      });
      actTd.append(revBtn);
    }

    const tokenKind = t.revokedAt ? 'red' : expired ? 'amber' : 'green';
    tr.append(
      cell(t.name),
      cell(`${t.tokenPrefix}...`, 'mono'),
      cell(t.userDisplayName || t.userEmail || String(t.userId)),
      cell((t.scopes || []).join(', '), 'mono'),
      cell(t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : 'Never', 'mono'),
      pillCell(status, tokenKind),
      actTd,
    );
    body.append(tr);
  }
}

async function verifyAuditChain() {
  const btn = $('verifyAuditBtn');
  const msg = $('auditVerifyMsg');
  const summary = $('auditVerifySummary');
  btn.disabled = true;
  setMsg(msg, '', '');
  summary.hidden = true;
  summary.textContent = '';
  try {
    const res = await authFetch('/api/audit/verify');
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data) {
      setMsg(msg, 'err', formatAdminApiError(parsed, 'Audit verification failed'));
      return;
    }
    const body = parsed.data;
    const sc = body.stageChains;
    if (body.ok) {
      const legacyPart = body.legacy ? `, ${body.legacy} legacy pre-chain` : '';
      const stagePart = sc && sc.totalStages > 0
        ? ` Stage chains verified (${sc.checkedStages} stage${sc.checkedStages === 1 ? '' : 's'} across ${sc.totalSubmissions} submission${sc.totalSubmissions === 1 ? '' : 's'}).`
        : '';
      setMsg(
        msg,
        'ok',
        (body.total === 0
          ? 'Audit chain verified — 0 entries.'
          : `Audit chain verified — ${body.chained} chained${legacyPart} (${body.total} total).`) + stagePart,
      );
      if (body.headHash) {
        summary.textContent = `Head #${body.headId}: ${body.headHash}`;
        summary.hidden = false;
      }
      return;
    }
    if (body.brokenAt) {
      const b = body.brokenAt;
      setMsg(
        msg,
        'err',
        `Audit chain integrity failure at entry #${b.id} (${b.reason}) — ${body.chained} chained verified before failure (${body.total} total).`,
      );
      const parts = [];
      if ('expectedPrevHash' in b) parts.push(`expected prevHash=${b.expectedPrevHash ?? 'null'}, actual=${b.actualPrevHash ?? 'null'}`);
      if ('expectedEntryHash' in b) parts.push(`expected entryHash=${b.expectedEntryHash}, actual=${b.actualEntryHash ?? 'null'}`);
      if (parts.length) {
        summary.textContent = parts.join(' | ');
        summary.hidden = false;
      }
      return;
    }
    if (sc && !sc.ok) {
      const b = sc.brokenAt || {};
      setMsg(
        msg,
        'err',
        `Stage signature chain integrity failure at submission #${b.submissionId ?? '?'} stage ${b.stageIndex ?? '?'} (${b.reason || 'tampered'}) — ${sc.checkedStages} stage(s) verified before failure (${sc.totalStages} total).`,
      );
      const parts = [];
      if ('expected' in b) parts.push(`expected=${b.expected ?? 'null'}, actual=${b.actual ?? 'null'}`);
      if (parts.length) {
        summary.textContent = parts.join(' | ');
        summary.hidden = false;
      }
    }
  } catch (err) {
    if (!err.authRequired) setMsg(msg, 'err', err.message);
  } finally {
    if (adminReady) btn.disabled = false;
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

// Register all event listeners immediately on module load (before any async init completes)
// so submitting forms early or during proxy errors never falls back to a native GET reload.
for (const fieldId of [...CREATE_USER_FIELDS, 'modalPassword', 'modalPin', 'modalMfaReason', 'modalActorPassword', 'modalActorMfaCode']) {
  const el = $(fieldId);
  el.addEventListener('input', () => clearFieldInvalid(fieldId));
  el.addEventListener('change', () => clearFieldInvalid(fieldId));
}

function syncAdminRoleConfirm() {
  const isAdmin = $('uRole')?.value === 'admin';
  const wrap = $('adminRoleConfirmWrap');
  if (wrap) wrap.hidden = !isAdmin;
  if (!isAdmin && $('uRoleAdminConfirm')) {
    $('uRoleAdminConfirm').checked = false;
    clearFieldInvalid('uRoleAdminConfirm');
  }
}

$('uRole')?.addEventListener('change', syncAdminRoleConfirm);
$('uRoleAdminConfirm')?.addEventListener('change', () => clearFieldInvalid('uRoleAdminConfirm'));
syncAdminRoleConfirm();

$('createUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('userMsg'), '', '');
  for (const fieldId of CREATE_USER_FIELDS) clearFieldInvalid(fieldId);

  if (!adminReady) {
    setMsg($('userMsg'), 'err', 'Administration controls are still initializing or locked.', { scroll: true });
    return;
  }

  const check = validateCreateUserInput({
    email: $('uEmail').value,
    displayName: $('uName').value,
    role: $('uRole').value,
    password: $('uPassword').value,
    pin: $('uPin').value,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('userMsg'), 'err', check.message, { scroll: true });
    return;
  }

  if (check.value.role === 'admin' && !$('uRoleAdminConfirm')?.checked) {
    syncAdminRoleConfirm();
    markFieldInvalid('uRoleAdminConfirm');
    setMsg($('userMsg'), 'err', 'Confirm the Administrator role checkbox before creating an admin user.', { scroll: true });
    return;
  }

  $('createUserBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.user) {
      setMsg($('userMsg'), 'err', formatAdminApiError(parsed, 'Could not create user'), { scroll: true });
      return;
    }
    $('createUserForm').reset();
    syncAdminRoleConfirm();
    setMsg($('userMsg'), 'ok', `Created user ${parsed.data.user.email}.`, { scroll: true });
    await refreshAll();
  } catch (err) {
    if (!err.authRequired) setMsg($('userMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (adminReady) $('createUserBtn').disabled = false;
  }
});

$('quickAgentPromptBtn').addEventListener('click', async () => {
  if (!adminReady) {
    setMsg($('inviteMsg'), 'err', 'Administration controls are still initializing or locked.', { scroll: true });
    return;
  }
  $('quickAgentPromptBtn').disabled = true;
  try {
    const uid = Number($('invUser').value);
    await generateAgentInvite({
      label: 'Owner AI Agent',
      ttlMinutes: 15,
      ...(Number.isInteger(uid) && uid > 0 ? { userId: uid } : {}),
    });
  } catch (err) {
    if (!err.authRequired) setMsg($('inviteMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (adminReady) $('quickAgentPromptBtn').disabled = false;
  }
});

$('createInviteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('inviteMsg'), '', '');
  clearFieldInvalid('invLabel');
  if (!adminReady) {
    setMsg($('inviteMsg'), 'err', 'Administration controls are still initializing or locked.', { scroll: true });
    return;
  }
  const scopes = [...$('invScopes').querySelectorAll('input:checked')].map((x) => x.value);
  const check = validateCreateInviteInput({
    label: $('invLabel').value,
    ttlMinutes: Number($('invTtl').value),
    scopes,
    userId: Number($('invUser').value),
  });
  if (!check.ok) {
    if ($(check.field)) markFieldInvalid(check.field);
    setMsg($('inviteMsg'), 'err', check.message, { scroll: true });
    return;
  }
  $('createInviteBtn').disabled = true;
  try {
    await generateAgentInvite(check.value);
  } catch (err) {
    if (!err.authRequired) setMsg($('inviteMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (adminReady) $('createInviteBtn').disabled = false;
  }
});

$('copyInvitePromptBtn').addEventListener('click', () => {
  navigator.clipboard?.writeText($('invitePromptText').value || '').catch(() => {});
});

$('copyInviteCurlBtn').addEventListener('click', () => {
  navigator.clipboard?.writeText($('inviteCurlText').textContent || '').catch(() => {});
});

$('createTokenForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('tokenMsg'), '', '');
  if (!adminReady) {
    setMsg($('tokenMsg'), 'err', 'Administration controls are still initializing or locked.', { scroll: true });
    return;
  }
  const scopes = [...$('tScopes').querySelectorAll('input:checked')].map((x) => x.value);
  const expiresRaw = $('tExpires').value.trim();
  $('createTokenBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: $('tName').value.trim(),
        userId: Number($('tUser').value),
        scopes,
        expiresInDays: expiresRaw ? Number(expiresRaw) : null,
      }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.record) {
      setMsg($('tokenMsg'), 'err', formatAdminApiError(parsed, 'Could not create token'), { scroll: true });
      return;
    }
    $('tokenPlaintext').textContent = parsed.data.token;
    $('tokenReveal').hidden = false;
    $('createTokenForm').reset();
    setMsg($('tokenMsg'), 'ok', `Created token ${parsed.data.record.name}.`, { scroll: true });
    await refreshAll();
  } catch (err) {
    if (!err.authRequired) setMsg($('tokenMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (adminReady) $('createTokenBtn').disabled = false;
  }
});

$('copyTokenBtn').addEventListener('click', () => {
  navigator.clipboard?.writeText($('tokenPlaintext').textContent || '').catch(() => {});
});

$('verifyAuditBtn').addEventListener('click', () => {
  if (adminReady) void verifyAuditChain();
});

$('selfRegForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('selfRegMsg'), '', '');
  clearFieldInvalid('selfRegDefaultRole');
  if (!adminReady) {
    setMsg($('selfRegMsg'), 'err', 'Administration controls are still initializing or locked.', { scroll: true });
    return;
  }

  const check = validateSelfRegistrationSettingsInput({
    enabled: Boolean($('selfRegEnabled').checked),
    defaultRole: $('selfRegDefaultRole').value,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('selfRegMsg'), 'err', check.message, { scroll: true });
    return;
  }

  $('saveSelfRegBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selfRegistration: check.value }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.selfRegistration) {
      setMsg($('selfRegMsg'), 'err', formatAdminApiError(parsed, 'Could not save registration settings'), { scroll: true });
      return;
    }
    const sr = parsed.data.selfRegistration;
    renderSelfRegSettings(sr);
    setMsg(
      $('selfRegMsg'),
      'ok',
      sr.enabled
        ? `Self-registration enabled (default role: ${sr.defaultRole}).`
        : `Self-registration disabled (default role saved as ${sr.defaultRole}).`,
      { scroll: true },
    );
  } catch (err) {
    if (!err.authRequired) setMsg($('selfRegMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (adminReady) $('saveSelfRegBtn').disabled = false;
  }
});

$('modalActorMfaMethod')?.addEventListener('change', syncActorMfaResetControls);

$('modalSendActorEmailBtn')?.addEventListener('click', async () => {
  setMsg($('adminModalMsg'), '', '');
  $('modalSendActorEmailBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/mfa/email/send-action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson) {
      return setMsg($('adminModalMsg'), 'err', formatAdminApiError(parsed, 'Could not send email code'));
    }
    setMsg($('adminModalMsg'), 'ok', `Sent 6-digit code to ${parsed.data?.maskedEmail || currentActorUser?.email || 'your email'}.`);
    $('modalActorMfaCode')?.focus?.();
  } catch (err) {
    if (!err.authRequired) setMsg($('adminModalMsg'), 'err', err.message);
  } finally {
    $('modalSendActorEmailBtn').disabled = false;
  }
});

$('adminModalForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!modalState || modalState.busy) return;
  setMsg($('adminModalMsg'), '', '');
  for (const id of ['modalPassword', 'modalPin', 'modalMfaReason', 'modalActorPassword', 'modalActorMfaCode']) {
    clearFieldInvalid(id);
  }

  const { mode, user } = modalState;
  const check =
    mode === 'password'
      ? validateResetPasswordInput($('modalPassword').value)
      : mode === 'pin'
        ? validateResetPinInput($('modalPin').value)
        : validateAdminResetMfaInput({
            reason: $('modalMfaReason').value,
            currentPassword: $('modalActorPassword').value,
            method: $('modalActorMfaMethod').value,
            code: $('modalActorMfaCode').value,
          });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('adminModalMsg'), 'err', check.message);
    return;
  }

  modalState.busy = true;
  $('adminModalSubmitBtn').disabled = true;
  $('adminModalClearPinBtn').disabled = true;
  try {
    let result;
    if (mode === 'password') {
      result = await patchUser(user.id, { password: check.value }, { okMessage: `Updated password for ${user.email}.`, announce: false });
    } else if (mode === 'pin') {
      result = await postUserAction(user.id, 'reset-pin', { pin: check.value }, `Updated PIN for ${user.email}.`, { announce: false });
    } else {
      const payload = { ...check.value };
      if (payload.method === 'passkey') {
        const optRes = await authFetch('/api/auth/mfa/passkey/challenge/options', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ purpose: 'action' }),
        });
        const optParsed = await parseApiResponse(optRes);
        if (!optParsed.ok || !optParsed.isJson || !optParsed.data?.options) {
          setMsg($('adminModalMsg'), 'err', formatAdminApiError(optParsed, 'Could not start passkey verification'));
          return;
        }
        payload.passkeyResponse = await getPasskeyAssertion(optParsed.data.options);
      }
      result = await postUserAction(user.id, 'reset-mfa', payload, `Reset 2FA for ${user.email}.`, { announce: false });
    }
    if (!result.ok) {
      if (!result.authRequired) setMsg($('adminModalMsg'), 'err', result.error || 'Action failed');
      return;
    }
    const okMessage =
      mode === 'password'
        ? `Updated password for ${user.email}.`
        : mode === 'pin'
          ? `Updated PIN for ${user.email}.`
          : `Reset 2FA for ${user.email}. They will enroll a new method on next sign-in.`;
    closeAdminModal();
    setMsg($('userMsg'), 'ok', okMessage, { scroll: true });
  } catch (err) {
    setMsg($('adminModalMsg'), 'err', err?.message || 'Verification cancelled or failed.');
  } finally {
    if (modalState) {
      modalState.busy = false;
      $('adminModalSubmitBtn').disabled = false;
      $('adminModalClearPinBtn').disabled = false;
    }
  }
});

$('adminModalClearPinBtn').addEventListener('click', async () => {
  if (!modalState || modalState.mode !== 'pin' || modalState.busy) return;
  const { user } = modalState;
  modalState.busy = true;
  $('adminModalSubmitBtn').disabled = true;
  $('adminModalClearPinBtn').disabled = true;
  setMsg($('adminModalMsg'), '', '');
  try {
    const result = await postUserAction(user.id, 'reset-pin', { pin: '' }, `Cleared PIN for ${user.email}.`, { announce: false });
    if (!result.ok) {
      if (!result.authRequired) setMsg($('adminModalMsg'), 'err', result.error || 'Could not clear PIN');
      return;
    }
    closeAdminModal();
    setMsg($('userMsg'), 'ok', `Cleared PIN for ${user.email}.`, { scroll: true });
  } finally {
    if (modalState) {
      modalState.busy = false;
      $('adminModalSubmitBtn').disabled = false;
      $('adminModalClearPinBtn').disabled = false;
    }
  }
});

$('adminModalCancelBtn').addEventListener('click', () => closeAdminModal());
$('adminModal').addEventListener('click', (e) => {
  if (e.target === $('adminModal') && !modalState?.busy) closeAdminModal();
});
$('adminModal').addEventListener('cancel', (e) => {
  e.preventDefault();
  if (modalState && !modalState.busy) closeAdminModal();
});

async function init() {
  try {
    const authState = await fetchAuthState();
    if (!authState) {
      setMsg(
        $('adminErr'),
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
    currentActorUser = currentUser;
    renderNav(currentUser);
    if (currentUser.role !== 'admin') {
      setMsg($('adminErr'), 'err', 'Administrator access is required for this page.');
      return;
    }
    if (!authState.mfaConfigured && !authState.adminMfaWaived) {
      setMsg($('adminErr'), 'err', 'MFA_KEY is not configured on the server; Administration stays locked until MFA is configured.');
      return;
    }
    if (!authState.adminMfaWaived && (authState.mfaEnrollmentRequired || !authState.mfaVerified)) {
      const errEl = $('adminErr');
      errEl.className = 'status show err';
      errEl.replaceChildren(
        document.createTextNode('Administrator accounts must enroll two-factor authentication before accessing admin controls. '),
        Object.assign(document.createElement('a'), { href: '/account.html#mfa', textContent: 'Set up 2FA on Account →' }),
      );
      return;
    }

    adminReady = true;
    setAdminControlsEnabled(true);
    await refreshAll();
    void verifyAuditChain();
  } catch (err) {
    setMsg($('adminErr'), 'err', err.message || 'Failed to initialize Administration.');
  }
}

void init();
