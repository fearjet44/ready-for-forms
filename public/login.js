import { CSRF_HEADERS, applyHeaderBranding, signOut } from '/auth.js';
import { safeNextUrl } from '/logic.js';
import {
  validateClaimStepCreds,
  validateClaimStepProfile,
  validateRegisterInput,
} from '/login-logic.js';
import { mountThemeToggle } from '/theme.js';
import { createPasskeyCredential, isWebAuthnSupported } from '/webauthn.js';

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
  email2faAvailable: false,
  step: 'creds', // 'code' | 'emailVerify' | 'creds' | 'profile' | 'mfa'
  claimToken: '',
  email: '',
  verifiedEmail: '',
  emailVerifiedProof: '',
  password: '',
  fullName: '',
  displayName: '',
  displayNameEdited: false,
  mfaMethod: 'email', // 'email' | 'passkey' | 'totp'
  totpStarted: false,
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
  emailVerify: {
    title: 'Verify email for 2FA',
    hint: 'Verify your administrator email now to automatically enable Email 2FA (recommended), or switch to an authenticator app or passkey.',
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
    hint: 'Choose Email code (recommended), Passkey, or an authenticator app (TOTP), and save your recovery codes.',
  },
};

function getWizardStepOrder() {
  const steps = [];
  if (wizard.requiresCode) steps.push('code');
  if (wizard.email2faAvailable) steps.push('emailVerify');
  steps.push('creds', 'profile', 'mfa');
  return steps;
}

function syncVerifiedEmailBadge() {
  const cur = $('claimEmail')?.value.trim() || '';
  const matches = Boolean(wizard.emailVerifiedProof && wizard.verifiedEmail && cur.toLowerCase() === wizard.verifiedEmail.toLowerCase());
  if ($('claimEmailVerifiedBadge')) $('claimEmailVerifiedBadge').hidden = !matches;
}

function renderClaimWizardStep(step) {
  wizard.step = step;
  const order = getWizardStepOrder();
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
  if ($('claimStepEmailVerifyForm')) $('claimStepEmailVerifyForm').hidden = step !== 'emailVerify';
  $('claimStepCredsForm').hidden = step !== 'creds';
  $('claimStepProfileForm').hidden = step !== 'profile';
  $('claimStepMfa').hidden = step !== 'mfa';
  if ($('claimEmailVerifyBackBtn')) $('claimEmailVerifyBackBtn').hidden = !wizard.requiresCode;
  $('claimCredsBackBtn').hidden = !(wizard.requiresCode || wizard.email2faAvailable);
  $('authMain')?.classList.toggle('wizard-wide', !$('claimWizard').hidden && step === 'mfa');

  showErr($('claimCodeMsg'), '');
  showErr($('claimEmailVerifyMsg'), '');
  showErr($('claimCredsMsg'), '');
  showErr($('claimMsg'), '');
  syncVerifiedEmailBadge();

  if (step === 'code') $('claimToken')?.focus?.();
  else if (step === 'emailVerify') $('claimVerifyEmailInput')?.focus?.();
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
    wizard.totpStarted = true;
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
  }
}

function selectClaimMfaMethod(method) {
  wizard.mfaMethod = method;
  const tabs = [
    ['claimMfaTabEmail', 'email', wizard.email2faAvailable],
    ['claimMfaTabPasskey', 'passkey', isWebAuthnSupported()],
    ['claimMfaTabTotp', 'totp', wizard.mfaConfigured],
  ];
  for (const [id, m, visible] of tabs) {
    const btn = $(id);
    if (!btn) continue;
    btn.hidden = !visible;
    btn.setAttribute('aria-selected', String(m === method));
    btn.classList.toggle('active', m === method);
  }
  if ($('claimMfaEmailBox')) $('claimMfaEmailBox').hidden = method !== 'email';
  if ($('claimMfaPasskeyBox')) $('claimMfaPasskeyBox').hidden = method !== 'passkey';
  if ($('claimMfaPendingBox')) $('claimMfaPendingBox').hidden = method !== 'totp' || !wizard.totpStarted;
  if (method === 'totp' && !wizard.totpStarted && wizard.password && wizard.mfaConfigured) {
    void startClaimMfaEnrollment(wizard.password);
  }
}

function showClaimRecoveryCodes(codes) {
  wizard.password = '';
  $('claimMfaSetupSection').hidden = true;
  if ($('claimMfaEscapeBar')) $('claimMfaEscapeBar').hidden = true;
  const list = Array.isArray(codes) ? codes : [];
  wizard.recoveryCodes = list;
  const grid = $('claimRecoveryCodesGrid');
  grid.replaceChildren();
  for (const rc of list) {
    const box = document.createElement('div');
    box.className = 'recovery-code';
    box.textContent = rc;
    grid.append(box);
  }
  if ($('claimRecoverySavedAck')) $('claimRecoverySavedAck').checked = false;
  $('claimRecoveryReveal').hidden = false;
  updateClaimRecoveryAck();
}

for (const fieldId of [
  ...REGISTER_FIELDS,
  ...CLAIM_CREDS_FIELDS,
  ...CLAIM_PROFILE_FIELDS,
  'claimToken',
  'claimVerifyEmailInput',
  'claimEmailCode',
  'forgotEmail',
]) {
  const el = $(fieldId);
  if (!el) continue;
  el.addEventListener('input', () => clearFieldInvalid(fieldId));
  el.addEventListener('change', () => clearFieldInvalid(fieldId));
}

$('claimEmail')?.addEventListener('input', syncVerifiedEmailBadge);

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

$('claimEmailVerifyBackBtn')?.addEventListener('click', () => renderClaimWizardStep('code'));
$('claimCredsBackBtn')?.addEventListener('click', () => {
  if (wizard.email2faAvailable) renderClaimWizardStep('emailVerify');
  else renderClaimWizardStep('code');
});
$('claimProfileBackBtn')?.addEventListener('click', () => renderClaimWizardStep('creds'));
$('claimSkipEmailVerifyBtn')?.addEventListener('click', () => {
  const typedEmail = $('claimVerifyEmailInput')?.value.trim();
  if (typedEmail && $('claimEmail') && !$('claimEmail').value.trim()) {
    $('claimEmail').value = typedEmail;
  }
  renderClaimWizardStep('creds');
});

$('claimMfaTabEmail')?.addEventListener('click', () => selectClaimMfaMethod('email'));
$('claimMfaTabPasskey')?.addEventListener('click', () => selectClaimMfaMethod('passkey'));
$('claimMfaTabTotp')?.addEventListener('click', () => selectClaimMfaMethod('totp'));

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
  if (email) {
    if ($('claimVerifyEmailInput') && !$('claimVerifyEmailInput').value.trim()) {
      $('claimVerifyEmailInput').value = email;
    }
    if ($('claimEmail') && !$('claimEmail').value.trim()) {
      $('claimEmail').value = email;
    }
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

$('claimSendEmailCodeBtn')?.addEventListener('click', async () => {
  showErr($('claimEmailVerifyMsg'), '');
  showMsg($('claimEmailSendStatus'), '', '');
  clearFieldInvalid('claimVerifyEmailInput');
  const email = $('claimVerifyEmailInput').value.trim();
  if (!email) {
    markFieldInvalid('claimVerifyEmailInput');
    return showErr($('claimEmailVerifyMsg'), 'Enter your administrator email address.');
  }
  $('claimSendEmailCodeBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/claim-admin/send-email-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ claimToken: wizard.claimToken || undefined, email }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showErr($('claimEmailVerifyMsg'), body.error || 'Could not send verification code.');
    $('claimEmailCodeWrap').hidden = false;
    $('claimVerifyEmailCodeBtn').hidden = false;
    showMsg($('claimEmailSendStatus'), 'ok', `6-digit code sent to ${body.maskedEmail || email}.`);
    $('claimSendEmailCodeBtn').textContent = 'Resend 6-digit code';
    $('claimEmailCode')?.focus?.();
  } catch {
    showErr($('claimEmailVerifyMsg'), 'Network error – check your connection and try again.');
  } finally {
    $('claimSendEmailCodeBtn').disabled = false;
  }
});

$('claimStepEmailVerifyForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showErr($('claimEmailVerifyMsg'), '');
  clearFieldInvalid('claimEmailCode');
  const email = $('claimVerifyEmailInput').value.trim();
  const code = $('claimEmailCode').value.trim();
  if (!email) {
    markFieldInvalid('claimVerifyEmailInput');
    return showErr($('claimEmailVerifyMsg'), 'Enter your administrator email address.');
  }
  if (!code) {
    markFieldInvalid('claimEmailCode');
    return showErr($('claimEmailVerifyMsg'), 'Enter the 6-digit code sent to your email.');
  }
  $('claimVerifyEmailCodeBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/claim-admin/verify-email-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ claimToken: wizard.claimToken || undefined, email, code }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      markFieldInvalid('claimEmailCode');
      return showErr($('claimEmailVerifyMsg'), body.error || 'Could not verify code.');
    }
    wizard.verifiedEmail = body.email || email;
    wizard.emailVerifiedProof = body.emailVerifiedProof || '';
    $('claimEmail').value = wizard.verifiedEmail;
    renderClaimWizardStep('creds');
  } catch {
    showErr($('claimEmailVerifyMsg'), 'Network error – check your connection and try again.');
  } finally {
    $('claimVerifyEmailCodeBtn').disabled = false;
  }
});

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
    if (body.email2faAvailable !== undefined) wizard.email2faAvailable = Boolean(body.email2faAvailable);
    prefillClaimIdentity(body);
    renderClaimWizardStep(wizard.email2faAvailable ? 'emailVerify' : 'creds');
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
    const canUseEmailProof =
      Boolean(wizard.emailVerifiedProof && wizard.verifiedEmail) &&
      wizard.email.toLowerCase() === wizard.verifiedEmail.toLowerCase();
    const res = await fetch('/api/auth/claim-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({
        email: wizard.email,
        displayName: check.value.displayName,
        password: wizard.password,
        ...(check.value.pin ? { pin: check.value.pin } : {}),
        ...(wizard.claimToken ? { claimToken: wizard.claimToken } : {}),
        ...(canUseEmailProof ? { emailVerifiedProof: wizard.emailVerifiedProof } : {}),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (body.code === 'invalid_claim_token' && wizard.requiresCode) {
        renderClaimWizardStep('code');
        return showErr($('claimCodeMsg'), body.error || 'Invalid or missing setup code');
      }
      if (body.code === 'invalid_email_proof') {
        wizard.emailVerifiedProof = '';
        syncVerifiedEmailBadge();
      }
      return showErr($('claimMsg'), body.error || 'Could not claim administrator seat');
    }

    wizard.fullName = check.value.fullName;
    wizard.displayName = check.value.displayName;
    wizard.adminMfaOptional = Boolean(body.adminMfaOptional);
    await tryStoreBrowserCredential({
      email: wizard.email,
      password: wizard.password,
      name: wizard.fullName || wizard.displayName,
    });

    if (body.mfaMethod === 'email' && Array.isArray(body.recoveryCodes)) {
      $('claimCreatedBanner').textContent = `Account created for ${wizard.email} — Email 2FA is active ✓`;
      renderClaimWizardStep('mfa');
      $('claimNoMfaFinish').hidden = true;
      showClaimRecoveryCodes(body.recoveryCodes);
      return;
    }

    if (wizard.adminMfaOptional) {
      $('claimCreatedBanner').textContent = body.emailVerified
        ? `Account created for ${wizard.email} — email verified ✓`
        : `Account created for ${wizard.email}.`;
    } else {
      $('claimCreatedBanner').textContent = `Account created for ${wizard.email}.`;
    }
    renderClaimWizardStep('mfa');

    const mfaReady = Boolean(body.mfaConfigured ?? wizard.mfaConfigured);
    const emailReady = Boolean(body.email2faAvailable ?? wizard.email2faAvailable);
    wizard.mfaConfigured = mfaReady;
    wizard.email2faAvailable = emailReady;
    if (mfaReady || emailReady || isWebAuthnSupported()) {
      $('claimMfaSetupSection').hidden = false;
      $('claimNoMfaFinish').hidden = true;
      const defaultMethod = emailReady ? 'email' : mfaReady ? 'totp' : 'passkey';
      selectClaimMfaMethod(defaultMethod);
    } else {
      wizard.password = '';
      $('claimMfaSetupSection').hidden = true;
      $('claimNoMfaFinish').hidden = false;
    }
    if ($('claimSoloSkipBox')) {
      $('claimSoloSkipBox').hidden = !(wizard.adminMfaOptional && !$('claimMfaSetupSection').hidden);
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

$('claimMfaEmailSendBtn')?.addEventListener('click', async () => {
  showMsg($('claimMfaEnrollMsg'), '', '');
  showMsg($('claimMfaEmailConfirmMsg'), '', '');
  $('claimMfaEmailSendBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/mfa/email/enroll/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ currentPassword: wizard.password }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('claimMfaEnrollMsg'), 'err', body.error || 'Could not send Email 2FA code.');
    $('claimMfaEmailConfirmForm').hidden = false;
    showMsg($('claimMfaEnrollMsg'), 'ok', `Sent a 6-digit code to ${body.maskedEmail || wizard.email}.`);
    $('claimMfaEmailConfirmCode')?.focus?.();
  } catch {
    showMsg($('claimMfaEnrollMsg'), 'err', 'Network error sending verification email.');
  } finally {
    $('claimMfaEmailSendBtn').disabled = false;
  }
});

$('claimMfaEmailConfirmForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('claimMfaEmailConfirmMsg'), '', '');
  const code = $('claimMfaEmailConfirmCode').value.trim();
  if (!code) return showMsg($('claimMfaEmailConfirmMsg'), 'err', 'Enter the 6-digit code sent to your email.');
  $('claimMfaEmailConfirmBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/mfa/email/enroll/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ code }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('claimMfaEmailConfirmMsg'), 'err', body.error || 'Could not verify email code.');
    $('claimMfaEmailConfirmForm').reset();
    showClaimRecoveryCodes(body.recoveryCodes);
  } catch {
    showMsg($('claimMfaEmailConfirmMsg'), 'err', 'Network error verifying code.');
  } finally {
    $('claimMfaEmailConfirmBtn').disabled = false;
  }
});

$('claimMfaPasskeyForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('claimMfaPasskeyMsg'), '', '');
  $('claimMfaPasskeyBtn').disabled = true;
  try {
    const optRes = await fetch('/api/auth/mfa/passkey/register/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ currentPassword: wizard.password }),
    });
    const optBody = await optRes.json().catch(() => ({}));
    if (!optRes.ok || !optBody.options) {
      return showMsg($('claimMfaPasskeyMsg'), 'err', optBody.error || 'Could not start passkey registration.');
    }
    const response = await createPasskeyCredential(optBody.options);
    const verRes = await fetch('/api/auth/mfa/passkey/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({
        label: $('claimMfaPasskeyLabel')?.value.trim() || 'Primary Passkey',
        response,
      }),
    });
    const verBody = await verRes.json().catch(() => ({}));
    if (!verRes.ok) return showMsg($('claimMfaPasskeyMsg'), 'err', verBody.error || 'Could not register passkey.');
    showClaimRecoveryCodes(verBody.recoveryCodes);
  } catch (err) {
    showMsg($('claimMfaPasskeyMsg'), 'err', err?.message || 'Passkey registration cancelled or failed.');
  } finally {
    $('claimMfaPasskeyBtn').disabled = false;
  }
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
    showClaimRecoveryCodes(body.recoveryCodes);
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
      wizard.email2faAvailable = Boolean(me.email2faAvailable);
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
            if (vBody.email2faAvailable !== undefined) wizard.email2faAvailable = Boolean(vBody.email2faAvailable);
            prefillClaimIdentity(vBody);
            renderClaimWizardStep(wizard.email2faAvailable ? 'emailVerify' : 'creds');
            return;
          }
          renderClaimWizardStep(wizard.requiresCode ? 'code' : wizard.email2faAvailable ? 'emailVerify' : 'creds');
          showErr(
            wizard.requiresCode ? $('claimCodeMsg') : wizard.email2faAvailable ? $('claimEmailVerifyMsg') : $('claimCredsMsg'),
            vBody.error || 'Setup link is invalid or has expired.',
          );
          return;
        } catch {
          renderClaimWizardStep(wizard.requiresCode ? 'code' : wizard.email2faAvailable ? 'emailVerify' : 'creds');
          showErr(
            wizard.requiresCode ? $('claimCodeMsg') : wizard.email2faAvailable ? $('claimEmailVerifyMsg') : $('claimCredsMsg'),
            'Could not verify setup link – check your connection and try again.',
          );
          return;
        }
      }
      renderClaimWizardStep(wizard.requiresCode ? 'code' : wizard.email2faAvailable ? 'emailVerify' : 'creds');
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
