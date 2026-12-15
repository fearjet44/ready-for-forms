import { mountThemeToggle } from '/theme.js';

export const CSRF_HEADERS = Object.freeze({ 'X-R4F-CSRF': '1' });

let latestFeatures = null;

export function redirectToLogin() {
  const next = location.pathname + location.search + location.hash;
  location.replace(`/login.html?next=${encodeURIComponent(next)}`);
}

export function redirectToMfa() {
  const next = location.pathname + location.search + location.hash;
  location.replace(`/mfa.html?next=${encodeURIComponent(next)}`);
}

export async function fetchAuthState() {
  try {
    const res = await fetch('/api/auth/me', { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.features && typeof data.features === 'object') {
      latestFeatures = data.features;
    }
    return data;
  } catch {
    return null;
  }
}

export async function requireAuth({ redirect = true } = {}) {
  const data = await fetchAuthState();
  if (!data) return null;
  if (!data.authenticated && data.mfaRequired) {
    if (redirect) redirectToMfa();
    return null;
  }
  if (!data.authenticated || !data.user) {
    if (redirect) redirectToLogin();
    return null;
  }
  return data.user;
}

export async function signOut() {
  await fetch('/api/auth/logout', { method: 'POST', headers: CSRF_HEADERS }).catch(() => {});
  location.replace('/login.html');
}

export async function authFetch(url, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const headers = { ...(method === 'GET' || method === 'HEAD' ? {} : CSRF_HEADERS), ...(options.headers || {}) };
  const res = await fetch(url, { cache: 'no-store', ...options, method, headers });
  if (res.status === 401) {
    const data = await res.clone().json().catch(() => ({}));
    if (data.locked) {
      redirectToLogin();
      throw Object.assign(new Error('Sign in required'), { authRequired: true });
    }
  }
  return res;
}

export function renderNav(user, headerEl = document.querySelector('header.top'), opts = {}) {
  if (!headerEl || !user) return;
  let nav = headerEl.querySelector('.nav-group');
  if (!nav) {
    nav = document.createElement('nav');
    nav.className = 'nav-group';
    headerEl.append(nav);
  }
  nav.replaceChildren();

  const features = opts.features ?? latestFeatures;
  const links = [['Forms', '/']];
  if (features?.batch !== false) links.push(['Batch', '/batch/']);
  links.push(['Records', '/records/']);
  if (features?.logbook !== false) links.push(['Logbook', '/logbook/']);
  if (user.role !== 'viewer') links.push(['Guest Links', '/guest-links/']);
  links.push(['Account', '/account.html']);
  if (user.role === 'admin') {
    links.push(
      ['Vault', '/vault/'],
      ['Delivery', '/delivery/'],
      ['Builder', '/builder/'],
      ['Configure', '/configure/'],
      ['Admin', '/admin/'],
    );
  }

  for (const [label, href] of links) {
    const a = document.createElement('a');
    a.className = 'nav-link';
    a.href = href;
    a.textContent = label;
    if (href === '/' ? location.pathname === '/' || location.pathname === '/index.html' : location.pathname.startsWith(href)) {
      a.classList.add('active');
    }
    nav.append(a);
  }

  const who = document.createElement('span');
  who.className = 'user-pill';
  who.textContent = `${user.displayName} · ${String(user.role || '').toUpperCase()}`;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'nav-signout';
  btn.textContent = 'Sign out';
  btn.addEventListener('click', signOut);

  nav.append(who, btn);
  mountThemeToggle(headerEl);
}
