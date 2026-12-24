import { CSRF_HEADERS, authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav, signOut } from '/auth.js';
import { imageFileToSignaturePng, mountSignaturePad } from '/sig-image.js';
import { createPasskeyCredential, getPasskeyAssertion, isWebAuthnSupported } from '/webauthn.js';

const $ = (id) => document.getElementById(id);
let authState = null;
let latestRecoveryCodes = [];
let hasPendingMfaSetup = false;
let recoveryAcknowledged = true;
let savedDefaultSignature = null;
const defaultSigPad = $('defaultSigPad') ? mountSignaturePad($('defaultSigPad')) : null;

function updateRecoveryAckControls() {
  const ack = Boolean($('recoverySavedAck')?.checked);
  recoveryAcknowledged = $('recoveryReveal').hidden || ack;
  const contBtn = $('recoveryContinueBtn');
  if (contBtn) contBtn.disabled = !ack;
  const adminLink = $('adminUnlockLink');
  if (adminLink) {
    if (ack) adminLink.removeAttribute('aria-disabled');
    else adminLink.setAttribute('aria-disabled', 'true');
  }
}

function showPendingMfaSetup(data, { resumed = false } = {}) {
  hasPendingMfaSetup = true;
  $('mfaQrImg').src = data.qrDataUrl;
  $('mfaSecretCode').textContent = data.secret;
  if ($('mfaManualKeyDetails')) $('mfaManualKeyDetails').open = false;
  if ($('mfaResumeNote')) $('mfaResumeNote').hidden = !resumed;
  if ($('mfaPendingExpiresNote')) {
    if (data.expiresAt) {
      $('mfaPendingExpiresNote').textContent = `Pending authenticator setup expires at ${new Date(data.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
      $('mfaPendingExpiresNote').hidden = false;
    } else {
      $('mfaPendingExpiresNote').hidden = true;
    }
  }
  $('mfaSetupBox').hidden = false;
  if ($('mfaPendingReplaceWarn')) $('mfaPendingReplaceWarn').hidden = false;
  if ($('mfaReplaceConfirm')) $('mfaReplaceConfirm').checked = false;
  $('mfaStartBtn').textContent = 'Generate new QR code';
}

function clearPendingMfaSetup() {
  hasPendingMfaSetup = false;
  $('mfaSetupBox').hidden = true;
  if ($('mfaResumeNote')) $('mfaResumeNote').hidden = true;
  if ($('mfaPendingExpiresNote')) $('mfaPendingExpiresNote').hidden = true;
  if ($('mfaPendingReplaceWarn')) $('mfaPendingReplaceWarn').hidden = true;
  if ($('mfaReplaceConfirm')) $('mfaReplaceConfirm').checked = false;
  $('mfaStartBtn').textContent = 'Set up authenticator app';
}

window.addEventListener('beforeunload', (e) => {
  if (!recoveryAcknowledged) {
    e.preventDefault();
    e.returnValue = '';
  }
});

function formatPinStatus(u, state) {
  if (u.pinLockedUntil && new Date(u.pinLockedUntil).getTime() > Date.now()) {
    const suffix = state?.plan === 'solo' ? '' : ' (contact an admin to unlock)';
    return `Locked until ${new Date(u.pinLockedUntil).toLocaleString()}${suffix}`;
  }
  return u.hasPin ? 'Configured' : 'Not set (required before signing)';
}

function formatMfaSummary(state) {
  const u = state.user;
  if (!u.mfaEnabled) {
    if (state.plan === 'solo' || state.adminMfaOptional) return 'Optional (not enrolled)';
    return u.role === 'admin' ? 'Required (not yet enrolled)' : 'Not enrolled';
  }
  const labels = (u.mfaMethods || []).map((m) => (m === 'email' ? 'Email' : m === 'passkey' ? 'Passkey' : 'TOTP'));
  const rem = state.remainingRecoveryCodes ?? 0;
  return `${labels.join(' + ') || 'Enabled'} (${rem} recovery code${rem === 1 ? '' : 's'} remaining)`;
}

function renderProfile(state) {
  const u = state.user;
  const isSolo = state.plan === 'solo';
  const items = [
    ['Name', u.displayName],
    ['Email', u.email],
    ...(isSolo ? [] : [['Role', u.roleLabel || u.role]]),
    ['Two-Factor Auth', formatMfaSummary(state)],
    ['Signing PIN', formatPinStatus(u, state)],
    ['Last sign-in', u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'Current session'],
  ];
  const wrap = $('profileInfo');
  wrap.replaceChildren();
  for (const [k, v] of items) {
    const box = document.createElement('div');
    box.className = 'field';
    const lbl = document.createElement('label');
    lbl.textContent = k;
    const val = document.createElement('div');
    val.className = k === 'Role' || k === 'Last sign-in' ? 'readonly-val mono' : 'readonly-val';
    val.textContent = v;
    box.append(lbl, val);
    wrap.append(box);
  }
}

const METHOD_DISPLAY = { email: 'Email 6-digit code', totp: 'Authenticator (TOTP)', passkey: 'Passkey' };

function syncMethodSelect(selectEl, codeWrap, sendBtn, methods) {
  if (!selectEl) return;
  const usable = (methods || []).filter((m) => m !== 'passkey' || isWebAuthnSupported());
  const list = usable.length ? usable : methods || [];
  const prev = selectEl.value;
  selectEl.replaceChildren();
  for (const m of list) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = METHOD_DISPLAY[m] || m;
    selectEl.append(opt);
  }
  if (prev && list.includes(prev)) selectEl.value = prev;
  const cur = selectEl.value;
  if (codeWrap) codeWrap.hidden = cur === 'passkey';
  if (sendBtn) sendBtn.hidden = cur !== 'email';
}

function renderPasskeysList(passkeys, user) {
  const wrap = $('passkeyList');
  if (!wrap) return;
  wrap.replaceChildren();
  if (!passkeys.length) return;
  const canRemovePasskey =
    user.mfaEmailEnabled || user.mfaTotpEnabled || passkeys.length > 1;
  for (const pk of passkeys) {
    const row = document.createElement('div');
    row.className = 'passkey-item';
    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = pk.label || 'Passkey';
    const meta = document.createElement('div');
    meta.className = 'hint mono';
    meta.style.margin = '2px 0 0';
    meta.textContent = pk.lastUsedAt
      ? `Last used ${new Date(pk.lastUsedAt).toLocaleString()}`
      : `Added ${new Date(pk.createdAt).toLocaleDateString()}`;
    info.append(title, meta);

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'secondary small';
    rmBtn.textContent = 'Remove';
    rmBtn.disabled = !canRemovePasskey;
    if (!canRemovePasskey) rmBtn.title = 'Add Email 2FA or TOTP before removing your last passkey';
    rmBtn.addEventListener('click', () => void handleRemovePasskey(pk.id));

    row.append(info, rmBtn);
    wrap.append(row);
  }
}

function renderMfaSection(state, passkeys = []) {
  const u = state.user;
  const pill = $('mfaStatusPill');
  if (u.mfaEnabled) {
    pill.textContent = 'ENABLED';
    pill.className = 'pill green';
  } else {
    pill.textContent = u.role === 'admin' && !state.adminMfaOptional ? 'REQUIRED' : 'NOT ENROLLED';
    pill.className = 'pill amber';
  }

  $('mfaKeyMissingNote').hidden = Boolean(state.mfaConfigured);
  $('mfaEnrollSection').hidden = Boolean(u.mfaEnabled);
  $('mfaManageSection').hidden = !u.mfaEnabled;

  if (!u.mfaEnabled) {
    if ($('mfaAccountContext')) {
      $('mfaAccountContext').textContent = `Setting up 2FA for ${u.email}`;
      $('mfaAccountContext').hidden = false;
    }
    if ($('mfaPendingExpiresNote') && state.mfaEnrollmentPending && state.mfaEnrollmentPendingExpiresAt) {
      $('mfaPendingExpiresNote').textContent = `Pending authenticator setup expires at ${new Date(state.mfaEnrollmentPendingExpiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
      $('mfaPendingExpiresNote').hidden = false;
    }
    const isSolo = state.plan === 'solo';
    $('mfaAdminNotice').hidden = !isSolo && u.role !== 'admin';
    if (isSolo || (u.role === 'admin' && state.adminMfaOptional)) {
      $('mfaAdminNotice').textContent =
        'Two-factor authentication is optional on Solo plans. You can turn on an email code, a passkey, or an authenticator app whenever you like.';
    }
  } else {
    const isSolo = state.plan === 'solo';
    const rem = Number(state.remainingRecoveryCodes ?? 0);
    $('recoveryCountText').textContent = `Unused recovery codes remaining: ${rem} of 8.`;
    const requireAdminMfaLock = !isSolo && u.role === 'admin' && !state.adminMfaOptional;
    $('mfaAdminLockNote').hidden = !requireAdminMfaLock;
    $('mfaDisableSection').hidden = requireAdminMfaLock;
    syncMethodSelect($('regenMethodSelect'), $('regenCodeWrap'), $('regenSendEmailBtn'), u.mfaMethods);
    syncMethodSelect($('disableMethodSelect'), $('disableCodeWrap'), $('disableSendEmailBtn'), u.mfaMethods);
  }

  // Email 2FA card
  const emailActive = Boolean(u.mfaEmailEnabled);
  const emailAvail = Boolean(state.email2faAvailable);
  $('emailMfaPill').textContent = emailActive ? 'ENABLED' : emailAvail ? 'AVAILABLE' : 'UNAVAILABLE';
  $('emailMfaPill').className = emailActive ? 'pill green' : 'pill';
  $('emailMfaUnavailableNote').hidden = emailActive || emailAvail;
  $('emailMfaStartForm').hidden = emailActive || !emailAvail;
  $('emailMfaRemoveForm').hidden = !emailActive;
  if (emailActive) {
    const hasOther = Boolean(u.mfaTotpEnabled || u.mfaPasskeyEnabled);
    $('emailMfaOnlyHint').hidden = hasOther;
    $('emailMfaRemoveControls').hidden = !hasOther;
  } else {
    $('emailMfaConfirmForm').hidden = true;
  }

  // Passkey card
  const pkCount = Number(u.mfaPasskeyCount ?? passkeys.length ?? 0);
  $('passkeyMfaPill').textContent = pkCount > 0 ? `${pkCount} ACTIVE` : 'NOT SET';
  $('passkeyMfaPill').className = pkCount > 0 ? 'pill green' : 'pill';
  const pkSupported = isWebAuthnSupported();
  $('passkeyUnsupportedNote').hidden = pkSupported;
  $('passkeyAddBtn').disabled = !pkSupported;
  renderPasskeysList(passkeys, u);

  // TOTP card
  const totpActive = Boolean(u.mfaTotpEnabled);
  $('totpMfaPill').textContent = totpActive ? 'ENABLED' : 'NOT SET';
  $('totpMfaPill').className = totpActive ? 'pill green' : 'pill';
  $('totpEnrollBox').hidden = totpActive;
  $('totpRemoveForm').hidden = !totpActive;
  $('mfaStartBtn').disabled = !state.mfaConfigured;
  $('mfaStartPassword').disabled = !state.mfaConfigured;
  if (totpActive) {
    const hasOther = Boolean(u.mfaEmailEnabled || u.mfaPasskeyEnabled);
    $('totpOnlyHint').hidden = hasOther;
    $('totpRemoveControls').hidden = !hasOther;
  }
}

function showRecoveryCodes(codes, user) {
  if (!Array.isArray(codes) || !codes.length) return;
  latestRecoveryCodes = codes;
  const grid = $('recoveryCodesGrid');
  grid.replaceChildren();
  for (const code of codes) {
    const box = document.createElement('div');
    box.className = 'recovery-code';
    box.textContent = code;
    grid.append(box);
  }
  if ($('recoverySavedAck')) $('recoverySavedAck').checked = false;
  $('adminUnlockLink').hidden = authState?.plan === 'solo' || user?.role !== 'admin';
  $('recoveryReveal').hidden = false;
  updateRecoveryAckControls();
}

function renderAgentOnboardSection(state) {
  const card = $('agentOnboardCard');
  if (!card) return;
  const u = state?.user;
  const isSolo = state?.plan === 'solo';
  card.hidden = !(u && (isSolo || u.role === 'admin') && (state.mfaVerified || state.adminMfaWaived));
}

function renderDataExportSection(state) {
  const card = $('dataExportCard');
  if (!card) return;
  card.hidden = !state?.user;
}

function renderBillingSection(state) {
  const pill = $('billingPlanPill');
  if (!pill) return;
  const plan = String(state?.plan || 'team').toUpperCase();
  pill.textContent = plan;
  pill.className = state?.plan === 'solo' ? 'pill green' : 'pill';
}

function renderDefaultSignatureSection(sig, { editing = false } = {}) {
  const savedView = $('defaultSigSavedView');
  const editorView = $('defaultSigEditor');
  if (!savedView || !editorView) return;
  if (sig && !editing) {
    savedView.hidden = false;
    editorView.hidden = true;
    const tag = encodeURIComponent(sig.signatureSha256 || sig.updatedAt || Date.now());
    $('defaultSigPreview').src = `/api/account/signature.png?v=${tag}`;
    $('defaultSigSavedMeta').textContent = `Saved as "${sig.name}". Preselected automatically in Batch Signing Step 2.`;
  } else {
    savedView.hidden = true;
    editorView.hidden = false;
    if ($('defaultSigName')) {
      $('defaultSigName').value = sig?.name || authState?.user?.displayName || '';
    }
    if ($('cancelDefaultSigEditBtn')) {
      $('cancelDefaultSigEditBtn').hidden = !sig;
    }
    defaultSigPad?.clear();
    defaultSigPad?.resize();
  }
}

function showMsg(el, kind, text) {
  if (!el) return;
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  el.textContent = text || '';
}

async function refreshAccountUi({ recoveryCodes = null } = {}) {
  authState = await fetchAuthState();
  if (!authState?.user) return;
  let passkeys = [];
  if (authState.user.mfaPasskeyEnabled) {
    try {
      const pkRes = await authFetch('/api/auth/mfa/passkeys');
      if (pkRes.ok) passkeys = (await pkRes.json()).passkeys || [];
    } catch {
      // Best-effort passkey list; the section renders with an empty list on failure.
    }
  }
  try {
    const sigRes = await authFetch('/api/account/signature');
    if (sigRes.ok) {
      savedDefaultSignature = (await sigRes.json()).signature || null;
    }
  } catch {
    // Best-effort signature fetch; the section renders in its default state on failure.
  }
  renderNav(authState.user);
  renderProfile(authState);
  renderMfaSection(authState, passkeys);
  renderDefaultSignatureSection(savedDefaultSignature, { editing: false });
  renderAgentOnboardSection(authState);
  renderDataExportSection(authState);
  renderBillingSection(authState);
  if (recoveryCodes?.length) showRecoveryCodes(recoveryCodes, authState.user);
}

$('mfaEnrollSignOutBtn')?.addEventListener('click', () => void signOut());
$('mfaEnrollForgotBtn')?.addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST', headers: CSRF_HEADERS }).catch(() => {});
  location.replace('/login.html?mode=forgot');
});

$('recoverySavedAck')?.addEventListener('change', updateRecoveryAckControls);
$('recoveryContinueBtn')?.addEventListener('click', () => {
  if (!$('recoverySavedAck')?.checked) return;
  $('recoveryReveal').hidden = true;
  latestRecoveryCodes = [];
  updateRecoveryAckControls();
});
$('adminUnlockLink')?.addEventListener('click', (e) => {
  if (!$('recoverySavedAck')?.checked) e.preventDefault();
});

$('emailMfaStartForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('emailMfaStartMsg'), '', '');
  showMsg($('emailMfaConfirmMsg'), '', '');
  const currentPassword = $('emailMfaStartPassword').value;
  if (!currentPassword) return showMsg($('emailMfaStartMsg'), 'err', 'Enter your current password.');
  $('emailMfaStartBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/mfa/email/enroll/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('emailMfaStartMsg'), 'err', body.error || 'Could not send email verification code.');
    $('emailMfaStartPassword').value = '';
    $('emailMfaConfirmForm').hidden = false;
    showMsg($('emailMfaStartMsg'), 'ok', `Sent 6-digit code to ${body.maskedEmail || authState?.user?.email}.`);
    $('emailMfaConfirmCode').focus();
  } catch (err) {
    if (!err.authRequired) showMsg($('emailMfaStartMsg'), 'err', err.message);
  } finally {
    $('emailMfaStartBtn').disabled = false;
  }
});

$('emailMfaConfirmForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('emailMfaConfirmMsg'), '', '');
  const code = $('emailMfaConfirmCode').value.trim();
  if (!code) return showMsg($('emailMfaConfirmMsg'), 'err', 'Enter the 6-digit code from your email.');
  $('emailMfaConfirmBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/mfa/email/enroll/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('emailMfaConfirmMsg'), 'err', body.error || 'Could not verify code.');
    $('emailMfaConfirmForm').reset();
    showMsg($('emailMfaStartMsg'), '', '');
    await refreshAccountUi({ recoveryCodes: body.recoveryCodes || null });
  } catch (err) {
    if (!err.authRequired) showMsg($('emailMfaConfirmMsg'), 'err', err.message);
  } finally {
    $('emailMfaConfirmBtn').disabled = false;
  }
});

$('emailMfaRemoveForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('emailMfaRemoveMsg'), '', '');
  const currentPassword = $('emailMfaRemovePassword').value;
  if (!currentPassword) return showMsg($('emailMfaRemoveMsg'), 'err', 'Enter your current password.');
  $('emailMfaRemoveBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/mfa/email/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('emailMfaRemoveMsg'), 'err', body.error || 'Could not remove Email 2FA.');
    $('emailMfaRemoveForm').reset();
    await refreshAccountUi();
  } catch (err) {
    if (!err.authRequired) showMsg($('emailMfaRemoveMsg'), 'err', err.message);
  } finally {
    $('emailMfaRemoveBtn').disabled = false;
  }
});

$('passkeyAddForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('passkeyMsg'), '', '');
  const currentPassword = $('passkeyPassword').value;
  const label = $('passkeyLabel').value.trim() || 'Passkey';
  if (!currentPassword) return showMsg($('passkeyMsg'), 'err', 'Enter your current password.');
  $('passkeyAddBtn').disabled = true;
  try {
    const optRes = await authFetch('/api/auth/mfa/passkey/register/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword }),
    });
    const optBody = await optRes.json().catch(() => ({}));
    if (!optRes.ok || !optBody.options) {
      return showMsg($('passkeyMsg'), 'err', optBody.error || 'Could not start passkey registration.');
    }
    const response = await createPasskeyCredential(optBody.options);
    const verRes = await authFetch('/api/auth/mfa/passkey/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, response }),
    });
    const verBody = await verRes.json().catch(() => ({}));
    if (!verRes.ok) return showMsg($('passkeyMsg'), 'err', verBody.error || 'Could not save passkey.');
    $('passkeyAddForm').reset();
    await refreshAccountUi({ recoveryCodes: verBody.recoveryCodes || null });
    showMsg($('passkeyMsg'), 'ok', `Passkey "${verBody.passkey?.label || label}" registered.`);
  } catch (err) {
    if (!err.authRequired) showMsg($('passkeyMsg'), 'err', err?.message || 'Passkey registration cancelled or failed.');
  } finally {
    $('passkeyAddBtn').disabled = !isWebAuthnSupported();
  }
});

async function handleRemovePasskey(passkeyId) {
  showMsg($('passkeyMsg'), '', '');
  const currentPassword = $('passkeyPassword').value;
  if (!currentPassword) {
    $('passkeyPassword').focus();
    return showMsg($('passkeyMsg'), 'err', 'Enter your current password above before removing a passkey.');
  }
  try {
    const res = await authFetch(`/api/auth/mfa/passkeys/${passkeyId}/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('passkeyMsg'), 'err', body.error || 'Could not remove passkey.');
    $('passkeyPassword').value = '';
    await refreshAccountUi();
    showMsg($('passkeyMsg'), 'ok', 'Passkey removed.');
  } catch (err) {
    if (!err.authRequired) showMsg($('passkeyMsg'), 'err', err.message);
  }
}

$('mfaStartForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('mfaStartMsg'), '', '');
  showMsg($('mfaConfirmMsg'), '', '');
  if (hasPendingMfaSetup && !$('mfaReplaceConfirm')?.checked) {
    return showMsg(
      $('mfaStartMsg'),
      'err',
      'Check the confirmation box above to replace your pending QR code, or verify the current QR code below.',
    );
  }
  const currentPassword = $('mfaStartPassword').value;
  if (!currentPassword) return showMsg($('mfaStartMsg'), 'err', 'Enter your current password.');

  $('mfaStartBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/mfa/enroll/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('mfaStartMsg'), 'err', body.error || 'Could not start MFA enrollment');
    $('mfaStartPassword').value = '';
    showPendingMfaSetup(body, { resumed: false });
    $('mfaConfirmCode').focus();
  } catch (err) {
    if (!err.authRequired) showMsg($('mfaStartMsg'), 'err', err.message);
  } finally {
    $('mfaStartBtn').disabled = !authState?.mfaConfigured;
  }
});

$('mfaCopySecretBtn').addEventListener('click', () => {
  navigator.clipboard?.writeText($('mfaSecretCode').textContent || '').catch(() => {});
});

$('mfaConfirmForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('mfaConfirmMsg'), '', '');
  const code = $('mfaConfirmCode').value.trim();
  if (!code) return showMsg($('mfaConfirmMsg'), 'err', 'Enter the 6-digit code from your authenticator app.');

  $('mfaConfirmBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/mfa/enroll/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('mfaConfirmMsg'), 'err', body.error || 'Could not verify code');
    $('mfaConfirmForm').reset();
    clearPendingMfaSetup();
    await refreshAccountUi({ recoveryCodes: body.recoveryCodes || null });
  } catch (err) {
    if (!err.authRequired) showMsg($('mfaConfirmMsg'), 'err', err.message);
  } finally {
    $('mfaConfirmBtn').disabled = false;
  }
});

$('totpRemoveForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('totpRemoveMsg'), '', '');
  const currentPassword = $('totpRemovePassword').value;
  if (!currentPassword) return showMsg($('totpRemoveMsg'), 'err', 'Enter your current password.');
  $('totpRemoveBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/mfa/totp/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('totpRemoveMsg'), 'err', body.error || 'Could not remove Authenticator app.');
    $('totpRemoveForm').reset();
    await refreshAccountUi();
  } catch (err) {
    if (!err.authRequired) showMsg($('totpRemoveMsg'), 'err', err.message);
  } finally {
    $('totpRemoveBtn').disabled = false;
  }
});

$('copyRecoveryBtn').addEventListener('click', () => {
  if (!latestRecoveryCodes.length) return;
  navigator.clipboard?.writeText(latestRecoveryCodes.join('\n')).catch(() => {});
});

$('dlRecoveryBtn').addEventListener('click', () => {
  if (!latestRecoveryCodes.length) return;
  const content = `Ready 4 Forms — Single-Use Recovery Codes (${authState?.user?.email || 'account'})\n\n${latestRecoveryCodes.join('\n')}\n`;
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'ready-for-forms-recovery-codes.txt';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
});

$('regenMethodSelect')?.addEventListener('change', () => {
  syncMethodSelect($('regenMethodSelect'), $('regenCodeWrap'), $('regenSendEmailBtn'), authState?.user?.mfaMethods);
});
$('disableMethodSelect')?.addEventListener('change', () => {
  syncMethodSelect($('disableMethodSelect'), $('disableCodeWrap'), $('disableSendEmailBtn'), authState?.user?.mfaMethods);
});

async function sendActionEmail(msgEl, btnEl) {
  showMsg(msgEl, '', '');
  btnEl.disabled = true;
  try {
    const res = await authFetch('/api/auth/mfa/email/send-action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg(msgEl, 'err', body.error || 'Could not send email code.');
    showMsg(msgEl, 'ok', `Sent 6-digit confirmation code to ${body.maskedEmail || authState?.user?.email}.`);
  } catch (err) {
    if (!err.authRequired) showMsg(msgEl, 'err', err.message);
  } finally {
    btnEl.disabled = false;
  }
}

$('regenSendEmailBtn')?.addEventListener('click', () => void sendActionEmail($('mfaRegenMsg'), $('regenSendEmailBtn')));
$('disableSendEmailBtn')?.addEventListener('click', () => void sendActionEmail($('mfaDisableMsg'), $('disableSendEmailBtn')));

async function obtainActionPasskeyAssertion() {
  const optRes = await authFetch('/api/auth/mfa/passkey/challenge/options', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purpose: 'action' }),
  });
  const optBody = await optRes.json().catch(() => ({}));
  if (!optRes.ok || !optBody.options) {
    throw new Error(optBody.error || 'Could not start passkey check.');
  }
  return getPasskeyAssertion(optBody.options);
}

$('mfaRegenForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('mfaRegenMsg'), '', '');
  const currentPassword = $('regenPassword').value;
  const method = $('regenMethodSelect')?.value || 'totp';
  const code = $('regenCode').value.trim();
  if (!currentPassword) return showMsg($('mfaRegenMsg'), 'err', 'Enter your current password.');
  if (method !== 'passkey' && !code) return showMsg($('mfaRegenMsg'), 'err', 'Enter your 6-digit verification code.');

  $('mfaRegenBtn').disabled = true;
  try {
    const payload = { currentPassword, method };
    if (method === 'passkey') payload.passkeyResponse = await obtainActionPasskeyAssertion();
    else payload.code = code;

    const res = await authFetch('/api/auth/mfa/recovery/regenerate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('mfaRegenMsg'), 'err', body.error || 'Could not regenerate recovery codes');
    $('mfaRegenForm').reset();
    await refreshAccountUi({ recoveryCodes: body.recoveryCodes || [] });
    showMsg($('mfaRegenMsg'), 'ok', 'Generated 8 new recovery codes. Previous codes are now invalid.');
  } catch (err) {
    if (!err.authRequired) showMsg($('mfaRegenMsg'), 'err', err.message);
  } finally {
    $('mfaRegenBtn').disabled = false;
  }
});

$('mfaDisableForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('mfaDisableMsg'), '', '');
  const currentPassword = $('disablePassword').value;
  const method = $('disableMethodSelect')?.value || 'totp';
  const code = $('disableCode').value.trim();
  if (!currentPassword) return showMsg($('mfaDisableMsg'), 'err', 'Enter your current password.');
  if (method !== 'passkey' && !code) return showMsg($('mfaDisableMsg'), 'err', 'Enter your 6-digit verification code.');

  $('mfaDisableBtn').disabled = true;
  try {
    const payload = { currentPassword, method };
    if (method === 'passkey') payload.passkeyResponse = await obtainActionPasskeyAssertion();
    else payload.code = code;

    const res = await authFetch('/api/auth/mfa/disable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('mfaDisableMsg'), 'err', body.error || 'Could not disable MFA');
    location.replace('/login.html');
  } catch (err) {
    if (!err.authRequired) showMsg($('mfaDisableMsg'), 'err', err.message);
  } finally {
    $('mfaDisableBtn').disabled = false;
  }
});

$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('pwMsg'), '', '');
  const currentPassword = $('currentPassword').value;
  const newPassword = $('newPassword').value;
  const confirmPassword = $('confirmPassword').value;
  if (!currentPassword || !newPassword) return showMsg($('pwMsg'), 'err', 'Enter your current and new password.');
  if (newPassword !== confirmPassword) return showMsg($('pwMsg'), 'err', 'New passwords do not match.');

  $('pwBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('pwMsg'), 'err', body.error || 'Could not update password');
    $('pwForm').reset();
    showMsg($('pwMsg'), 'ok', 'Password updated.');
  } catch (err) {
    if (!err.authRequired) showMsg($('pwMsg'), 'err', err.message);
  } finally {
    $('pwBtn').disabled = false;
  }
});

$('pinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('pinMsg'), '', '');
  const currentPassword = $('pinCurrentPassword').value;
  const pin = $('newPin').value.trim();
  const confirmPin = $('confirmPin').value.trim();
  if (!currentPassword) return showMsg($('pinMsg'), 'err', 'Enter your current password.');
  if (!/^\d{4,8}$/.test(pin)) return showMsg($('pinMsg'), 'err', 'Signing PIN must be 4–8 numeric digits.');
  if (pin !== confirmPin) return showMsg($('pinMsg'), 'err', 'Signing PINs do not match.');

  $('pinBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, pin }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('pinMsg'), 'err', body.error || 'Could not save signing PIN');
    $('pinForm').reset();
    await refreshAccountUi();
    showMsg($('pinMsg'), 'ok', 'Signing PIN saved.');
  } catch (err) {
    if (!err.authRequired) showMsg($('pinMsg'), 'err', err.message);
  } finally {
    $('pinBtn').disabled = false;
  }
});

$('replaceDefaultSigBtn')?.addEventListener('click', () => {
  showMsg($('defaultSigMsg'), '', '');
  renderDefaultSignatureSection(savedDefaultSignature, { editing: true });
});

$('cancelDefaultSigEditBtn')?.addEventListener('click', () => {
  showMsg($('defaultSigMsg'), '', '');
  renderDefaultSignatureSection(savedDefaultSignature, { editing: false });
});

$('clearDefaultSigPadBtn')?.addEventListener('click', () => {
  defaultSigPad?.clear();
});

$('uploadDefaultSigBtn')?.addEventListener('click', () => {
  $('defaultSigFile')?.click();
});

$('defaultSigFile')?.addEventListener('change', async () => {
  const file = $('defaultSigFile')?.files?.[0];
  if ($('defaultSigFile')) $('defaultSigFile').value = '';
  if (!file) return;
  showMsg($('defaultSigMsg'), '', '');
  try {
    const png = await imageFileToSignaturePng(file);
    defaultSigPad?.loadDataUrl(png);
  } catch (err) {
    showMsg($('defaultSigMsg'), 'err', err.message || 'Could not load image.');
  }
});

$('defaultSigForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('defaultSigMsg'), '', '');
  const name = $('defaultSigName')?.value?.trim() || '';
  if (!name) return showMsg($('defaultSigMsg'), 'err', 'Enter the signer name.');
  const signature = defaultSigPad?.png() || '';
  if (!signature) return showMsg($('defaultSigMsg'), 'err', 'Draw or upload a signature first.');
  $('saveDefaultSigBtn').disabled = true;
  try {
    const res = await authFetch('/api/account/signature', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, signature }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.signature) {
      return showMsg($('defaultSigMsg'), 'err', body.error || 'Could not save default signature.');
    }
    savedDefaultSignature = body.signature;
    defaultSigPad?.clear();
    renderDefaultSignatureSection(savedDefaultSignature, { editing: false });
    showMsg($('defaultSigMsg'), 'ok', 'Default signature saved.');
  } catch (err) {
    if (!err.authRequired) showMsg($('defaultSigMsg'), 'err', err.message || 'Could not save default signature.');
  } finally {
    $('saveDefaultSigBtn').disabled = false;
  }
});

$('clearDefaultSigBtn')?.addEventListener('click', async () => {
  showMsg($('defaultSigMsg'), '', '');
  $('clearDefaultSigBtn').disabled = true;
  try {
    const res = await authFetch('/api/account/signature', { method: 'DELETE' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return showMsg($('defaultSigMsg'), 'err', body.error || 'Could not clear default signature.');
    }
    savedDefaultSignature = null;
    defaultSigPad?.clear();
    renderDefaultSignatureSection(null, { editing: true });
    showMsg($('defaultSigMsg'), 'ok', 'Default signature cleared.');
  } catch (err) {
    if (!err.authRequired) showMsg($('defaultSigMsg'), 'err', err.message || 'Could not clear default signature.');
  } finally {
    $('clearDefaultSigBtn').disabled = false;
  }
});

$('acctQuickAgentBtn')?.addEventListener('click', async () => {
  showMsg($('acctAgentMsg'), '', '');
  $('acctQuickAgentBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/agent-invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Owner AI Agent', ttlMinutes: 15 }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.agent_prompt) {
      showMsg($('acctAgentMsg'), 'err', body.error || 'Could not generate agent setup prompt');
      return;
    }
    $('acctInviteMeta').textContent = `Single-use invite (${body.invite.codePrefix}...) expires ${new Date(body.invite.expiresAt).toLocaleString()}:`;
    $('acctInvitePromptText').value = body.agent_prompt;
    $('acctInviteReveal').hidden = false;
    let copied = false;
    try {
      await navigator.clipboard?.writeText(body.agent_prompt);
      copied = Boolean(navigator.clipboard?.writeText);
    } catch {
      copied = false;
    }
    showMsg(
      $('acctAgentMsg'),
      'ok',
      copied ? 'Setup prompt generated and copied to clipboard.' : 'Setup prompt generated — copy and paste it into your agent.',
    );
  } catch (err) {
    if (!err.authRequired) showMsg($('acctAgentMsg'), 'err', err.message);
  } finally {
    $('acctQuickAgentBtn').disabled = false;
  }
});

$('acctCopyPromptBtn')?.addEventListener('click', () => {
  navigator.clipboard?.writeText($('acctInvitePromptText').value || '').catch(() => {});
});

$('downloadDataExportBtn')?.addEventListener('click', async () => {
  showMsg($('dataExportMsg'), '', '');
  const btn = $('downloadDataExportBtn');
  btn.disabled = true;
  try {
    const res = await authFetch('/api/account/export');
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      showMsg($('dataExportMsg'), 'err', body.error || `Could not export data (HTTP ${res.status}).`);
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ready-for-forms-export-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showMsg($('dataExportMsg'), 'ok', 'Workspace JSON export downloaded.');
  } catch (err) {
    if (!err.authRequired) showMsg($('dataExportMsg'), 'err', err.message || 'Could not download export.');
  } finally {
    btn.disabled = false;
  }
});

async function init() {
  authState = await fetchAuthState();
  if (!authState) return;
  if (!authState.authenticated && authState.mfaRequired) {
    redirectToMfa();
    return;
  }
  if (!authState.authenticated || !authState.user) {
    redirectToLogin();
    return;
  }
  await refreshAccountUi();

  if (!authState.user.mfaTotpEnabled && authState.mfaEnrollmentPending && authState.mfaConfigured) {
    try {
      const res = await authFetch('/api/auth/mfa/enroll/pending');
      if (res.ok) {
        const pending = await res.json();
        if (pending?.pending && pending.qrDataUrl) {
          showPendingMfaSetup(pending, { resumed: true });
        }
      }
    } catch {
      // Best-effort MFA setup resume; the user can still start setup fresh.
    }
  }
}

void init();
