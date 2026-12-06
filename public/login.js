import { CSRF_HEADERS } from '/auth.js';
import { safeNextUrl } from '/logic.js';
import { mountThemeToggle } from '/theme.js';

mountThemeToggle();

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const nextUrl = safeNextUrl(params.get('next'));

function showErr(el, text) {
  el.textContent = text;
  el.classList.toggle('show', Boolean(text));
}

try {
  const res = await fetch('/api/auth/me', { cache: 'no-store' });
  const me = await res.json();
  if (me.authenticated) location.replace(nextUrl);
  else if (me.mfaRequired) location.replace(`/mfa.html?next=${encodeURIComponent(nextUrl)}`);
  else if (me.setupRequired) {
    $('loginForm').hidden = true;
    $('claimForm').hidden = false;
    $('claimTokenField').hidden = !me.claimTokenRequired;
    $('claimMfaWarn').hidden = Boolean(me.mfaConfigured);
  }
} catch {
  showErr($('loginMsg'), 'Cannot reach the server – check the connection and try again.');
}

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
