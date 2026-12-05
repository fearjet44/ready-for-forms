import { CSRF_HEADERS } from '/auth.js';
import { safeNextUrl } from '/logic.js';
import { mountThemeToggle } from '/theme.js';

mountThemeToggle();

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const nextUrl = safeNextUrl(params.get('next'));

function showErr(text) {
  const el = $('loginMsg');
  el.textContent = text;
  el.classList.toggle('show', Boolean(text));
}

try {
  const res = await fetch('/api/auth/me', { cache: 'no-store' });
  const me = await res.json();
  if (me.authenticated) location.replace(nextUrl);
  if (me.setupRequired) $('setupNote').hidden = false;
} catch {
  showErr('Cannot reach the server – check the connection and try again.');
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showErr('');
  const email = $('email').value.trim();
  const password = $('password').value;
  if (!email || !password) return showErr('Enter your email and password.');

  $('loginBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ email, password }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showErr(body.error || 'Sign in failed');
    location.replace(nextUrl);
  } catch {
    showErr('Network error – check your connection and try again.');
  } finally {
    $('loginBtn').disabled = false;
  }
});
