import { CSRF_HEADERS } from '/auth.js';
import { LOGIN_PASSWORD_MIN_LENGTH } from '/login-logic.js';
import { mountThemeToggle } from '/theme.js';

mountThemeToggle();

const $ = (id) => document.getElementById(id);

function readResetToken() {
  const qs = new URLSearchParams(location.search);
  const fromSearch = (qs.get('token') || '').trim();
  if (fromSearch) return fromSearch;
  if (location.hash && location.hash.length > 1) {
    const hs = new URLSearchParams(location.hash.slice(1));
    const fromHash = (hs.get('token') || '').trim();
    if (fromHash) return fromHash;
  }
  return '';
}

const resetToken = readResetToken();
if (resetToken && (location.search || location.hash)) {
  try {
    history.replaceState(null, '', '/reset-password.html');
  } catch {
    // Ignore history restrictions in sandboxed environments.
  }
}

function showMsg(kind, text) {
  const el = $('resetMsg');
  if (!el) return;
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  el.textContent = text;
}

$('toggleResetPwBtn')?.addEventListener('click', () => {
  const input = $('newPassword');
  const confirm = $('confirmPassword');
  const btn = $('toggleResetPwBtn');
  if (!input || !btn) return;
  const showing = input.type === 'text';
  const nextType = showing ? 'password' : 'text';
  input.type = nextType;
  if (confirm) confirm.type = nextType;
  btn.textContent = showing ? 'Show' : 'Hide';
  btn.setAttribute('aria-pressed', showing ? 'false' : 'true');
});

$('resetForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg('', '');
  const newPassword = $('newPassword').value;
  const confirmPassword = $('confirmPassword').value;
  if (newPassword.length < LOGIN_PASSWORD_MIN_LENGTH) {
    $('newPassword').focus?.();
    return showMsg('err', `Password must be at least ${LOGIN_PASSWORD_MIN_LENGTH} characters.`);
  }
  if (newPassword !== confirmPassword) {
    $('confirmPassword').focus?.();
    return showMsg('err', 'Passwords do not match.');
  }

  $('resetSubmitBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/password-reset/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ token: resetToken, newPassword }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return showMsg('err', body.error || 'Reset link is invalid or has expired. Request a new one.');
    }
    $('resetForm').hidden = true;
    $('resetSuccessBox').hidden = false;
  } catch {
    showMsg('err', 'Network error – check your connection and try again.');
  } finally {
    $('resetSubmitBtn').disabled = false;
  }
});

function init() {
  if (!resetToken) {
    $('resetMissingToken').hidden = false;
    $('resetForm').hidden = true;
    return;
  }
  $('resetMissingToken').hidden = true;
  $('resetForm').hidden = false;
  $('newPassword')?.focus?.();
}

init();
