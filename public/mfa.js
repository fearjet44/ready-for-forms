import { CSRF_HEADERS, signOut } from '/auth.js';
import { safeNextUrl } from '/logic.js';
import { mountThemeToggle } from '/theme.js';

mountThemeToggle();

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const nextUrl = safeNextUrl(params.get('next'));

function showErr(text) {
  const el = $('mfaMsg');
  el.textContent = text;
  el.classList.toggle('show', Boolean(text));
}

try {
  const res = await fetch('/api/auth/me', { cache: 'no-store' });
  const me = await res.json();
  if (me.authenticated) location.replace(nextUrl);
  else if (!me.mfaRequired) location.replace(`/login.html?next=${encodeURIComponent(nextUrl)}`);
  else if (me.user?.email) {
    $('mfaWho').textContent = `Enter the 6-digit authenticator code or single-use recovery code for ${me.user.email}.`;
  }
} catch {
  showErr('Cannot reach the server – check the connection and try again.');
}

$('mfaCancelBtn').addEventListener('click', () => signOut());

$('mfaForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showErr('');
  const code = $('mfaCode').value.trim();
  if (!code) return showErr('Enter your 6-digit code or recovery code.');

  $('mfaVerifyBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/mfa/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ code }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && body.locked) {
        location.replace('/login.html');
        return;
      }
      return showErr(body.error || 'Verification failed');
    }
    location.replace(nextUrl);
  } catch {
    showErr('Network error – check your connection and try again.');
  } finally {
    $('mfaVerifyBtn').disabled = false;
  }
});
