import { CSRF_HEADERS, applyHeaderBranding, signOut } from '/auth.js';
import { safeNextUrl } from '/logic.js';
import {
  validateClaimStepCreds,
  validateClaimStepProfile,
  validateRegisterInput,
} from '/login-logic.js';
import { mountThemeToggle } from '/theme.js';

mountThemeToggle();

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const claimParam = String(params.get('claim') || '').trim();
if (claimParam && typeof history?.replaceState === 'function') {
  const cleanUrl = new URL(location.href);
  cleanUrl.searchParams.delete('claim');
  history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
}
const nextUrl = safeNextUrl(params.get('next'));
const REGISTER_FIELDS = ['regEmail', 'regName', 'regPassword', 'regPasswordConfirm', 'regPin'];
const CLAIM_CREDS_FIELDS = ['claimEmail', 'claimPassword', 'claimPasswordConfirm'];
const CLAIM_PROFILE_FIELDS = ['claimFullName', 'claimName', 'claimPin'];

const wizard = {
  requiresCode: false,
  mfaConfigured: false,
  step: 'creds', // 'code' | 'creds' | 'profile' | 'mfa'
  claimToken: '',
  email: '',
  password: '',
  fullName: '',
  displayName: '',
  displayNameEdited: false,
  recoveryCodes: [],
  recoveryAckRequired: false,
};

function showErr(el, text) {
  if (!el) return;
  el.className = text ? 'status err show' : 'status err';
  el.textContent = text;
}

function showMsg(el, kind, text) {
  if (!el) return;
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  el.textContent = text;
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

function setMode(mode) {
  showErr($('loginMsg'), '');
  showMsg($('forgotMsg'), '', '');
  showErr($('registerMsg'), '');
  for (const fieldId of REGISTER_FIELDS) clearFieldInvalid(fieldId);
  $('loginForm').hidden = mode !== 'login';
  $('forgotForm').hidden = mode !== 'forgot';
  $('registerForm').hidden = mode !== 'register';
  $('claimWizard').hidden = mode !== 'claim';
  $('authMain')?.classList.toggle('wizard-wide', mode === 'claim' && wizard.step === 'mfa');

  if (mode === 'register') $('regEmail').focus?.();
  else if (mode === 'forgot') {
    const curEmail = $('email')?.value?.trim();
    if (curEmail && !$('forgotEmail').value) $('forgotEmail').value = curEmail;
    $('forgotEmail').focus?.();
  } else if (mode === 'login') $('email').focus?.();
}

const STEP_TITLES = {
  code: {
    title: 'Enter setup code',
    hint: 'Enter the one-time setup code from your welcome email to begin claiming this workspace.',
  },
  creds: {
    title: 'Create administrator login',
    hint: 'Choose your administrator email and a strong password (10+ characters).',
  },
  profile: {
    title: 'Your name & signing PIN',
    hint: 'Tell us how your name should appear on signed forms and audit records.',
  },
  mfa: {
    title: 'Secure with two-factor authentication',
    hint: 'Enroll an authenticator app (TOTP) and save your recovery codes to unlock Administration.',
  },
};

function renderClaimWizardStep(step) {
  wizard.step = step;
  const order = wizard.requiresCode ? ['code', 'creds', 'profile', 'mfa'] : ['creds', 'profile', 'mfa'];
  const idx = Math.max(0, order.indexOf(step));
  const total = order.length;

  $('claimStepKicker').textContent = `Step ${idx + 1} of ${total}`;
  const bar = $('claimWizardBar');
  bar.replaceChildren();
  for (let i = 0; i < total; i++) {
    const pip = document.createElement('span');
    pip.className = `wizard-pip${i < idx ? ' done' : i === idx ? ' active' : ''}`;
    bar.append(pip);
  }

  const meta = STEP_TITLES[step] || STEP_TITLES.creds;
  $('claimWizardTitle').textContent = meta.title;
  $('claimWizardHint').textContent = meta.hint;

  $('claimStepCodeForm').hidden = step !== 'code';
  $('claimStepCredsForm').hidden = step !== 'creds';
  $('claimStepProfileForm').hidden = step !== 'profile';
  $('claimStepMfa').hidden = step !== 'mfa';
  $('claimCredsBackBtn').hidden = !wizard.requiresCode;
  $('authMain')?.classList.toggle('wizard-wide', !$('claimWizard').hidden && step === 'mfa');

  showErr($('claimCodeMsg'), '');
  showErr($('claimCredsMsg'), '');
  showErr($('claimMsg'), '');

  if (step === 'code') $('claimToken')?.focus?.();
  else if (step === 'creds') $('claimEmail')?.focus?.();
  else if (step === 'profile') {
    $('claimProfileEmailPill').textContent = `Administrator account: ${wizard.email}`;
    $('claimFullName')?.focus?.();
  }
}

function updateClaimRecoveryAck() {
  const ack = Boolean($('claimRecoverySavedAck')?.checked);
  wizard.recoveryAckRequired = !$('claimRecoveryReveal').hidden && !ack;
  for (const id of ['claimFinishHomeLink', 'claimFinishAdminLink']) {
    const link = $(id);
    if (!link) continue;
    if (ack) link.removeAttribute('aria-disabled');
    else link.setAttribute('aria-disabled', 'true');
  }
}

window.addEventListener('beforeunload', (e) => {
  if (wizard.recoveryAckRequired) {
    e.preventDefault();
    e.returnValue = '';
  }
});

async function tryStoreBrowserCredential({ email, password, name }) {
  try {
    if (typeof window.PasswordCredential === 'function' && navigator.credentials?.store) {
      const cred = new window.PasswordCredential({ id: email, password, name: name || email });
      await navigator.credentials.store(cred);
    }
  } catch {
    // Non-fatal: browser credential APIs are optional/restricted in some contexts.
  }
}

async function startClaimMfaEnrollment(password) {
  const msgEl = $('claimMfaEnrollMsg');
  showMsg(msgEl, '', '');
  try {
    const res = await fetch('/api/auth/mfa/enroll/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ currentPassword: password }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      showMsg(msgEl, 'err', body.error || 'Could not start 2FA enrollment automatically. You can finish setup on Account.');
      return;
    }
    $('claimMfaQrImg').src = body.qrDataUrl;
    $('claimMfaSecretCode').textContent = body.secret;
    if ($('claimMfaManualDetails')) $('claimMfaManualDetails').open = false;
    if (body.expiresAt && $('claimMfaExpiresNote')) {
      $('claimMfaExpiresNote').textContent = `Pending setup expires at ${new Date(body.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
      $('claimMfaExpiresNote').hidden = false;
    }
    $('claimMfaPendingBox').hidden = false;
    $('claimMfaConfirmCode')?.focus?.();
  } catch {
    showMsg(msgEl, 'err', 'Network error starting 2FA enrollment. Open Account or refresh to retry.');
  } finally {
    // Never retain the plaintext password in memory longer than necessary.
    wizard.password = '';
  }
}

for (const fieldId of [...REGISTER_FIELDS, ...CLAIM_CREDS_FIELDS, ...CLAIM_PROFILE_FIELDS, 'claimToken', 'forgotEmail']) {
  const el = $(fieldId);
  if (!el) continue;
  el.addEventListener('input', () => clearFieldInvalid(fieldId));
  el.addEventListener('change', () => clearFieldInvalid(fieldId));
}

$('claimFullName')?.addEventListener('input', () => {
  if (!wizard.displayNameEdited) {
    $('claimName').value = $('claimFullName').value;
  }
});

$('claimName')?.addEventListener('input', () => {
  const dn = $('claimName').value.trim();
  const fn = $('claimFullName').value.trim();
  wizard.displayNameEdited = dn !== '' && dn !== fn;
});

$('toggleClaimPwBtn')?.addEventListener('click', () => {
  const pw = $('claimPassword');
  const confirm = $('claimPasswordConfirm');
  const btn = $('toggleClaimPwBtn');
  if (!pw || !btn) return;
  const showing = pw.type === 'text';
  const nextType = showing ? 'password' : 'text';
  pw.type = nextType;
  if (confirm) confirm.type = nextType;
  btn.textContent = showing ? 'Show' : 'Hide';
  btn.setAttribute('aria-pressed', showing ? 'false' : 'true');
});

$('showRegisterBtn').addEventListener('click', () => setMode('register'));
$('showLoginBtn').addEventListener('click', () => setMode('login'));
$('showForgotBtn').addEventListener('click', () => setMode('forgot'));
$('forgotBackBtn').addEventListener('click', () => setMode('login'));

$('claimCredsBackBtn')?.addEventListener('click', () => renderClaimWizardStep('code'));
$('claimProfileBackBtn')?.addEventListener('click', () => renderClaimWizardStep('creds'));

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showErr($('loginMsg'), '');
  const email = $('email').value.trim();
  const password = $('password').value;
  if (!email || !password) return showErr($('loginMsg'), 'Enter your email and password.');

  $('loginBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ email, password }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showErr($('loginMsg'), body.error || 'Sign in failed');
    if (body.mfaRequired) {
      location.replace(`/mfa.html?next=${encodeURIComponent(nextUrl)}`);
      return;
    }
    location.replace(nextUrl);
  } catch {
    showErr($('loginMsg'), 'Network error – check your connection and try again.');
  } finally {
    $('loginBtn').disabled = false;
  }
});

$('forgotForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('forgotMsg'), '', '');
  clearFieldInvalid('forgotEmail');
  const email = $('forgotEmail').value.trim();
  if (!email) {
    markFieldInvalid('forgotEmail');
    return showMsg($('forgotMsg'), 'err', 'Enter your account email address.');
  }

  $('forgotBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/password-reset/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ email }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return showMsg($('forgotMsg'), 'err', body.error || 'Could not send reset email.');
    }
    showMsg(
      $('forgotMsg'),
      'ok',
      body.message || 'If an active account exists for that email, a password reset link has been sent.',
    );
  } catch {
    showMsg($('forgotMsg'), 'err', 'Network error – check your connection and try again.');
  } finally {
    $('forgotBtn').disabled = false;
  }
});

$('registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showErr($('registerMsg'), '');
  for (const fieldId of REGISTER_FIELDS) clearFieldInvalid(fieldId);

  const check = validateRegisterInput({
    email: $('regEmail').value,
    displayName: $('regName').value,
    password: $('regPassword').value,
    confirmPassword: $('regPasswordConfirm').value,
    pin: $('regPinField').hidden ? '' : $('regPin').value,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    return showErr($('registerMsg'), check.message);
  }

  $('registerBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify(check.value),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showErr($('registerMsg'), body.error || 'Could not create account');
    location.replace(nextUrl);
  } catch {
    showErr($('registerMsg'), 'Network error – check your connection and try again.');
  } finally {
    $('registerBtn').disabled = false;
  }
});

function prefillClaimIdentity({ email = '', displayName = '' } = {}) {
  if (email && $('claimEmail') && !$('claimEmail').value.trim()) {
    $('claimEmail').value = email;
  }
  if (displayName) {
    if ($('claimFullName') && !$('claimFullName').value.trim()) {
      $('claimFullName').value = displayName;
    }
    if ($('claimName') && !$('claimName').value.trim()) {
      $('claimName').value = displayName;
    }
  }
}

$('claimStepCodeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showErr($('claimCodeMsg'), '');
  clearFieldInvalid('claimToken');
  const code = $('claimToken').value.trim();
  if (!code) {
    markFieldInvalid('claimToken');
    return showErr($('claimCodeMsg'), 'Enter your one-time setup code.');
  }

  $('claimStepCodeBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/claim-admin/verify-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ claimToken: code }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      markFieldInvalid('claimToken');
      return showErr($('claimCodeMsg'), body.error || 'Invalid or missing setup code.');
    }
    wizard.claimToken = code;
    prefillClaimIdentity(body);
    renderClaimWizardStep('creds');
  } catch {
    showErr($('claimCodeMsg'), 'Network error – check your connection and try again.');
  } finally {
    $('claimStepCodeBtn').disabled = false;
  }
});

$('claimStepCredsForm').addEventListener('submit', (e) => {
  e.preventDefault();
  showErr($('claimCredsMsg'), '');
  for (const id of CLAIM_CREDS_FIELDS) clearFieldInvalid(id);
  const check = validateClaimStepCreds({
    email: $('claimEmail').value,
    password: $('claimPassword').value,
    confirmPassword: $('claimPasswordConfirm').value,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    return showErr($('claimCredsMsg'), check.message);
  }
  wizard.email = check.value.email;
  wizard.password = check.value.password;
  renderClaimWizardStep('profile');
});

$('claimStepProfileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showErr($('claimMsg'), '');
  for (const id of CLAIM_PROFILE_FIELDS) clearFieldInvalid(id);

  const check = validateClaimStepProfile({
    fullName: $('claimFullName').value,
    displayName: $('claimName').value,
    pin: $('claimPin').value,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    return showErr($('claimMsg'), check.message);
  }
  if (!wizard.email || !wizard.password) {
    renderClaimWizardStep('creds');
    return;
  }

  $('claimBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/claim-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({
        email: wizard.email,
        displayName: check.value.displayName,
        password: wizard.password,
        ...(check.value.pin ? { pin: check.value.pin } : {}),
        ...(wizard.claimToken ? { claimToken: wizard.claimToken } : {}),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (body.code === 'invalid_claim_token' && wizard.requiresCode) {
        renderClaimWizardStep('code');
        return showErr($('claimCodeMsg'), body.error || 'Invalid or missing setup code');
      }
      return showErr($('claimMsg'), body.error || 'Could not claim administrator seat');
    }

    wizard.fullName = check.value.fullName;
    wizard.displayName = check.value.displayName;
    await tryStoreBrowserCredential({
      email: wizard.email,
      password: wizard.password,
      name: wizard.fullName || wizard.displayName,
    });

    $('claimCreatedBanner').textContent = `Account created for ${wizard.email}.`;
    renderClaimWizardStep('mfa');

    const mfaReady = Boolean(body.mfaConfigured ?? wizard.mfaConfigured);
    if (mfaReady) {
      $('claimMfaSetupSection').hidden = false;
      $('claimNoMfaFinish').hidden = true;
      await startClaimMfaEnrollment(wizard.password);
    } else {
      wizard.password = '';
      $('claimMfaSetupSection').hidden = true;
      $('claimNoMfaFinish').hidden = false;
    }
  } catch {
    showErr($('claimMsg'), 'Network error – check your connection and try again.');
  } finally {
    $('claimBtn').disabled = false;
  }
});

$('claimMfaCopySecretBtn')?.addEventListener('click', () => {
  navigator.clipboard?.writeText($('claimMfaSecretCode').textContent || '').catch(() => {});
});

$('claimMfaConfirmForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('claimMfaConfirmMsg'), '', '');
  const code = $('claimMfaConfirmCode').value.trim();
  if (!code) return showMsg($('claimMfaConfirmMsg'), 'err', 'Enter the 6-digit code from your authenticator app.');

  $('claimMfaConfirmBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/mfa/enroll/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ code }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('claimMfaConfirmMsg'), 'err', body.error || 'Could not verify code');
    $('claimMfaConfirmForm').reset();
    $('claimMfaPendingBox').hidden = true;
    $('claimMfaEscapeBar').hidden = true;

    const codes = Array.isArray(body.recoveryCodes) ? body.recoveryCodes : [];
    wizard.recoveryCodes = codes;
    const grid = $('claimRecoveryCodesGrid');
    grid.replaceChildren();
    for (const rc of codes) {
      const box = document.createElement('div');
      box.className = 'recovery-code';
      box.textContent = rc;
      grid.append(box);
    }
    if ($('claimRecoverySavedAck')) $('claimRecoverySavedAck').checked = false;
    $('claimRecoveryReveal').hidden = false;
    updateClaimRecoveryAck();
  } catch {
    showMsg($('claimMfaConfirmMsg'), 'err', 'Network error verifying 2FA code.');
  } finally {
    $('claimMfaConfirmBtn').disabled = false;
  }
});

$('claimRecoverySavedAck')?.addEventListener('change', updateClaimRecoveryAck);
for (const linkId of ['claimFinishHomeLink', 'claimFinishAdminLink']) {
  $(linkId)?.addEventListener('click', (e) => {
    if (!$('claimRecoverySavedAck')?.checked) {
      e.preventDefault();
      return;
    }
    wizard.recoveryAckRequired = false;
  });
}

$('claimCopyRecoveryBtn')?.addEventListener('click', () => {
  if (!wizard.recoveryCodes.length) return;
  navigator.clipboard?.writeText(wizard.recoveryCodes.join('\n')).catch(() => {});
});

$('claimDlRecoveryBtn')?.addEventListener('click', () => {
  if (!wizard.recoveryCodes.length) return;
  const content = `Ready 4 Forms — Single-Use Recovery Codes (${wizard.email || 'account'})\n\n${wizard.recoveryCodes.join('\n')}\n`;
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'ready-for-forms-recovery-codes.txt';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
});

$('claimMfaSignOutBtn')?.addEventListener('click', () => void signOut());
$('claimMfaForgotBtn')?.addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST', headers: CSRF_HEADERS }).catch(() => {});
  location.replace('/login.html?mode=forgot');
});

async function init() {
  try {
    const res = await fetch('/api/auth/me', { cache: 'no-store' });
    const me = await res.json();
    if (me.branding) applyHeaderBranding(me.branding);
    if (me.authenticated) {
      location.replace(nextUrl);
      return;
    }
    if (me.mfaRequired) {
      location.replace(`/mfa.html?next=${encodeURIComponent(nextUrl)}`);
      return;
    }
    if (me.setupRequired) {
      wizard.requiresCode = Boolean(me.claimTokenRequired);
      wizard.mfaConfigured = Boolean(me.mfaConfigured);
      $('claimMfaWarn').hidden = Boolean(me.mfaConfigured);
      setMode('claim');
      if (claimParam) {
        try {
          const vRes = await fetch('/api/auth/claim-admin/verify-code', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
            body: JSON.stringify({ claimToken: claimParam }),
          });
          const vBody = await vRes.json().catch(() => ({}));
          if (vRes.ok) {
            wizard.claimToken = claimParam;
            prefillClaimIdentity(vBody);
            renderClaimWizardStep('creds');
            return;
          }
          renderClaimWizardStep(wizard.requiresCode ? 'code' : 'creds');
          showErr(
            wizard.requiresCode ? $('claimCodeMsg') : $('claimCredsMsg'),
            vBody.error || 'Setup link is invalid or has expired.',
          );
          return;
        } catch {
          renderClaimWizardStep(wizard.requiresCode ? 'code' : 'creds');
          showErr(
            wizard.requiresCode ? $('claimCodeMsg') : $('claimCredsMsg'),
            'Could not verify setup link – check your connection and try again.',
          );
          return;
        }
      }
      renderClaimWizardStep(wizard.requiresCode ? 'code' : 'creds');
      return;
    }
    if (params.get('mode') === 'forgot') {
      setMode('forgot');
    }
    if (me.selfRegistrationEnabled) {
      $('showRegisterWrap').hidden = false;
      $('regPinField').hidden = !me.selfRegistrationPinApplicable;
      if (params.get('mode') === 'register') {
        setMode('register');
      }
    }
  } catch {
    showErr($('loginMsg'), 'Cannot reach the server – check the connection and try again.');
  }
}

void init();
