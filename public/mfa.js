import { CSRF_HEADERS, applyHeaderBranding, signOut } from '/auth.js';
import { safeNextUrl } from '/logic.js';
import { mountThemeToggle } from '/theme.js';
import { getPasskeyAssertion, isWebAuthnSupported } from '/webauthn.js';

mountThemeToggle();

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const nextUrl = safeNextUrl(params.get('next'));

let mfaState = {
  user: null,
  methods: [],
  activeMethod: 'totp', // 'email' | 'passkey' | 'totp' | 'recovery'
  emailSent: false,
};

function showMsg(kind, text) {
  const el = $('mfaMsg');
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  el.textContent = text || '';
}

async function sendChallengeEmail({ auto = false } = {}) {
  showMsg('', '');
  $('mfaSendEmailBtn').disabled = true;
  try {
    const res = await fetch('/api/auth/mfa/email/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: '{}',
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (!auto) showMsg('err', body.error || 'Could not send verification email.');
      return;
    }
    mfaState.emailSent = true;
    $('mfaEmailHint').textContent = `Sent a 6-digit verification code to ${body.maskedEmail || mfaState.user?.email || 'your email'}.`;
    $('mfaSendEmailBtn').textContent = 'Resend 6-digit email code';
  } catch {
    if (!auto) showMsg('err', 'Network error sending email verification code.');
  } finally {
    $('mfaSendEmailBtn').disabled = false;
  }
}

function selectMethod(method) {
  mfaState.activeMethod = method;
  showMsg('', '');
  const enrolled = mfaState.methods;
  const tabDefs = [
    ['mfaTabEmail', 'email', enrolled.includes('email')],
    ['mfaTabPasskey', 'passkey', enrolled.includes('passkey') && isWebAuthnSupported()],
    ['mfaTabTotp', 'totp', enrolled.includes('totp')],
    ['mfaTabRecovery', 'recovery', true],
  ];
  for (const [id, m, visible] of tabDefs) {
    const btn = $(id);
    if (!btn) continue;
    btn.hidden = !visible;
    btn.classList.toggle('active', m === method);
    btn.setAttribute('aria-selected', String(m === method));
  }

  $('mfaEmailActions').hidden = method !== 'email';
  $('mfaPasskeyPanel').hidden = method !== 'passkey';
  $('mfaCodeWrap').hidden = method === 'passkey';
  $('mfaVerifyBtn').hidden = method === 'passkey';

  if (method === 'email') {
    $('mfaCodeLabel').textContent = '6-digit email verification code';
    $('mfaCode').placeholder = '123456';
    $('mfaCode').inputMode = 'numeric';
    if (!mfaState.emailSent) void sendChallengeEmail({ auto: true });
    $('mfaCode')?.focus?.();
  } else if (method === 'totp') {
    $('mfaCodeLabel').textContent = '6-digit authenticator code';
    $('mfaCode').placeholder = '123456';
    $('mfaCode').inputMode = 'numeric';
    $('mfaCode')?.focus?.();
  } else if (method === 'recovery') {
    $('mfaCodeLabel').textContent = 'Single-use recovery code';
    $('mfaCode').placeholder = 'XXXXX-XXXXX';
    $('mfaCode').inputMode = 'text';
    $('mfaCode')?.focus?.();
  }
}

for (const id of ['mfaTabEmail', 'mfaTabPasskey', 'mfaTabTotp', 'mfaTabRecovery']) {
  $(id)?.addEventListener('click', () => selectMethod($(id).dataset.method));
}

$('mfaSendEmailBtn')?.addEventListener('click', () => void sendChallengeEmail({ auto: false }));
$('mfaCancelBtn')?.addEventListener('click', () => void signOut());

$('mfaPasskeyBtn')?.addEventListener('click', async () => {
  showMsg('', '');
  $('mfaPasskeyBtn').disabled = true;
  try {
    const optRes = await fetch('/api/auth/mfa/passkey/challenge/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ purpose: 'authenticate' }),
    });
    const optBody = await optRes.json().catch(() => ({}));
    if (!optRes.ok || !optBody.options) {
      return showMsg('err', optBody.error || 'Could not start passkey sign-in.');
    }
    const response = await getPasskeyAssertion(optBody.options);
    const verRes = await fetch('/api/auth/mfa/passkey/challenge/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ response }),
    });
    const verBody = await verRes.json().catch(() => ({}));
    if (!verRes.ok) {
      if (verRes.status === 401 && verBody.locked) {
        location.replace('/login.html');
        return;
      }
      return showMsg('err', verBody.error || 'Passkey verification failed.');
    }
    location.replace(nextUrl);
  } catch (err) {
    showMsg('err', err?.message || 'Passkey verification cancelled or failed.');
  } finally {
    $('mfaPasskeyBtn').disabled = false;
  }
});

$('mfaForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg('', '');
  if (mfaState.activeMethod === 'passkey') return;
  const code = $('mfaCode').value.trim();
  if (!code) return showMsg('err', 'Enter your 6-digit verification code or recovery code.');

  $('mfaVerifyBtn').disabled = true;
  try {
    const payload =
      mfaState.activeMethod === 'email' || mfaState.activeMethod === 'totp'
        ? { code, method: mfaState.activeMethod }
        : { code };
    const res = await fetch('/api/auth/mfa/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && body.locked) {
        location.replace('/login.html');
        return;
      }
      return showMsg('err', body.error || 'Verification failed');
    }
    location.replace(nextUrl);
  } catch {
    showMsg('err', 'Network error – check your connection and try again.');
  } finally {
    $('mfaVerifyBtn').disabled = false;
  }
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
    if (!me.mfaRequired) {
      location.replace(`/login.html?next=${encodeURIComponent(nextUrl)}`);
      return;
    }
    mfaState.user = me.user || null;
    const methods = Array.isArray(me.user?.mfaMethods) && me.user.mfaMethods.length
      ? me.user.mfaMethods
      : me.user?.mfaTotpEnabled
        ? ['totp']
        : [];
    mfaState.methods = methods;
    if (me.user?.email) {
      $('mfaWho').textContent = `Complete second-factor verification for ${me.user.email}.`;
    }
    $('mfaMethodTabs').hidden = false;
    const preferred =
      methods.includes('email')
        ? 'email'
        : methods.includes('passkey') && isWebAuthnSupported()
          ? 'passkey'
          : methods[0] || 'totp';
    // If login already auto-sent an email code for single-method email users, hint gracefully
    if (methods.length === 1 && methods[0] === 'email') {
      mfaState.emailSent = true;
      $('mfaEmailHint').textContent = `A 6-digit code was emailed to ${me.user.email}. Click resend if needed.`;
      $('mfaSendEmailBtn').textContent = 'Resend 6-digit email code';
    }
    selectMethod(preferred);
  } catch {
    showMsg('err', 'Cannot reach the server – check the connection and try again.');
  }
}

void init();
