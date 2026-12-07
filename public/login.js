import { CSRF_HEADERS } from '/auth.js';
import { safeNextUrl } from '/logic.js';
import { validateRegisterInput } from '/login-logic.js';
import { mountThemeToggle } from '/theme.js';

mountThemeToggle();

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const nextUrl = safeNextUrl(params.get('next'));
const REGISTER_FIELDS = ['regEmail', 'regName', 'regPassword', 'regPasswordConfirm', 'regPin'];

function showErr(el, text) {
  el.textContent = text;
  el.classList.toggle('show', Boolean(text));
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
  showErr($('registerMsg'), '');
  showErr($('claimMsg'), '');
  for (const fieldId of REGISTER_FIELDS) clearFieldInvalid(fieldId);
  $('loginForm').hidden = mode !== 'login';
  $('registerForm').hidden = mode !== 'register';
  $('claimForm').hidden = mode !== 'claim';
  if (mode === 'register') $('regEmail').focus?.();
  else if (mode === 'login') $('email').focus?.();
}

for (const fieldId of REGISTER_FIELDS) {
  const el = $(fieldId);
  el.addEventListener('input', () => clearFieldInvalid(fieldId));
  el.addEventListener('change', () => clearFieldInvalid(fieldId));
}

$('showRegisterBtn').addEventListener('click', () => setMode('register'));
$('showLoginBtn').addEventListener('click', () => setMode('login'));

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

$('claimForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showErr($('claimMsg'), '');
  const email = $('claimEmail').value.trim();
  const displayName = $('claimName').value.trim();
  const password = $('claimPassword').value;
  const confirm = $('claimPasswordConfirm').value;
  const pin = $('claimPin').value.trim();
  const claimToken = $('claimToken').value.trim();
  if (!email || !displayName || !password) {
    return showErr($('claimMsg'), 'Enter an administrator email, display name, and password.');
  }
  if (password !== confirm) {
    return showErr($('claimMsg'), 'Passwords do not match.');
  }

  $('claimBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/claim-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({
        email,
        displayName,
        password,
        ...(pin ? { pin } : {}),
        ...(claimToken ? { claimToken } : {}),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showErr($('claimMsg'), body.error || 'Could not claim administrator seat');
    location.replace('/account.html#mfa');
  } catch {
    showErr($('claimMsg'), 'Network error – check your connection and try again.');
  } finally {
    $('claimBtn').disabled = false;
  }
});

async function init() {
  try {
    const res = await fetch('/api/auth/me', { cache: 'no-store' });
    const me = await res.json();
    if (me.authenticated) {
      location.replace(nextUrl);
      return;
    }
    if (me.mfaRequired) {
      location.replace(`/mfa.html?next=${encodeURIComponent(nextUrl)}`);
      return;
    }
    if (me.setupRequired) {
      setMode('claim');
      $('claimTokenField').hidden = !me.claimTokenRequired;
      $('claimMfaWarn').hidden = Boolean(me.mfaConfigured);
      return;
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
