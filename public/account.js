import { CSRF_HEADERS, authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav, signOut } from '/auth.js';

const $ = (id) => document.getElementById(id);
let authState = null;
let latestRecoveryCodes = [];
let hasPendingMfaSetup = false;
let recoveryAcknowledged = true;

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

function formatPinStatus(u) {
  if (u.pinLockedUntil && new Date(u.pinLockedUntil).getTime() > Date.now()) {
    return `Locked until ${new Date(u.pinLockedUntil).toLocaleString()} (contact an admin to unlock)`;
  }
  return u.hasPin ? 'Configured' : 'Not set (required before signing)';
}

function renderProfile(state) {
  const u = state.user;
  const mfaLabel = u.mfaEnabled
    ? `Enabled (${state.remainingRecoveryCodes ?? 0} recovery code${state.remainingRecoveryCodes === 1 ? '' : 's'} remaining)`
    : u.role === 'admin'
      ? 'Required (not yet enrolled)'
      : 'Not enrolled';
  const items = [
    ['Name', u.displayName],
    ['Email', u.email],
    ['Role', u.role],
    ['TOTP MFA', mfaLabel],
    ['Signing PIN', formatPinStatus(u)],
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

function renderMfaSection(state) {
  const u = state.user;
  const pill = $('mfaStatusPill');
  if (u.mfaEnabled) {
    pill.textContent = 'ENABLED';
    pill.className = 'pill green';
  } else {
    pill.textContent = u.role === 'admin' ? 'REQUIRED' : 'NOT ENROLLED';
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
    $('mfaAdminNotice').hidden = u.role !== 'admin';
    $('mfaStartBtn').disabled = !state.mfaConfigured;
    $('mfaStartPassword').disabled = !state.mfaConfigured;
  } else {
    const rem = Number(state.remainingRecoveryCodes ?? 0);
    $('recoveryCountText').textContent = `Unused recovery codes remaining: ${rem} of 8.`;
    $('mfaAdminLockNote').hidden = u.role !== 'admin';
    $('mfaDisableSection').hidden = u.role === 'admin';
    $('mfaRegenBtn').disabled = !state.mfaConfigured;
  }
}

function showRecoveryCodes(codes, user) {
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
  $('adminUnlockLink').hidden = user?.role !== 'admin';
  $('recoveryReveal').hidden = false;
  updateRecoveryAckControls();
}

function renderAgentOnboardSection(state) {
  const card = $('agentOnboardCard');
  if (!card) return;
  const u = state?.user;
  card.hidden = !(u && u.role === 'admin' && u.mfaEnabled && state.mfaVerified);
}

function showMsg(el, kind, text) {
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  el.textContent = text;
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
  if (!$('recoverySavedAck')?.checked) {
    e.preventDefault();
  }
});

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
    authState = await fetchAuthState();
    if (authState?.user) {
      renderNav(authState.user);
      renderProfile(authState);
      renderMfaSection(authState);
      renderAgentOnboardSection(authState);
      showRecoveryCodes(body.recoveryCodes || [], authState.user);
    }
  } catch (err) {
    if (!err.authRequired) showMsg($('mfaConfirmMsg'), 'err', err.message);
  } finally {
    $('mfaConfirmBtn').disabled = false;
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

$('mfaRegenForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('mfaRegenMsg'), '', '');
  const currentPassword = $('regenPassword').value;
  const code = $('regenCode').value.trim();
  if (!currentPassword || !code) return showMsg($('mfaRegenMsg'), 'err', 'Enter your current password and 6-digit TOTP code.');

  $('mfaRegenBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/mfa/recovery/regenerate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, code }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('mfaRegenMsg'), 'err', body.error || 'Could not regenerate recovery codes');
    $('mfaRegenForm').reset();
    authState = await fetchAuthState();
    if (authState?.user) {
      renderProfile(authState);
      renderMfaSection(authState);
      showRecoveryCodes(body.recoveryCodes || [], authState.user);
    }
    showMsg($('mfaRegenMsg'), 'ok', 'Generated 8 new recovery codes. Previous codes are now invalid.');
  } catch (err) {
    if (!err.authRequired) showMsg($('mfaRegenMsg'), 'err', err.message);
  } finally {
    $('mfaRegenBtn').disabled = !authState?.mfaConfigured;
  }
});

$('mfaDisableForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('mfaDisableMsg'), '', '');
  const currentPassword = $('disablePassword').value;
  const code = $('disableCode').value.trim();
  if (!currentPassword || !code) return showMsg($('mfaDisableMsg'), 'err', 'Enter your current password and 6-digit TOTP code.');

  $('mfaDisableBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/mfa/disable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, code }),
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
    authState = await fetchAuthState();
    if (authState?.user) renderProfile(authState);
    showMsg($('pinMsg'), 'ok', 'Signing PIN saved.');
  } catch (err) {
    if (!err.authRequired) showMsg($('pinMsg'), 'err', err.message);
  } finally {
    $('pinBtn').disabled = false;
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
  renderNav(authState.user);
  renderProfile(authState);
  renderMfaSection(authState);
  renderAgentOnboardSection(authState);

  if (!authState.user.mfaEnabled && authState.mfaEnrollmentPending && authState.mfaConfigured) {
    try {
      const res = await authFetch('/api/auth/mfa/enroll/pending');
      if (res.ok) {
        const pending = await res.json();
        if (pending?.pending && pending.qrDataUrl) {
          showPendingMfaSetup(pending, { resumed: true });
        }
      }
    } catch {}
  }
}

void init();
