import { applyHeaderBranding, renderSidebarShell } from '/nav.js';

export const CSRF_HEADERS = Object.freeze({ 'X-R4F-CSRF': '1' });

let latestFeatures = null;
let latestBranding = null;
let latestPlan = null;
let latestLabels = null;
let latestRoles = null;
let latestCanSign = null;

export function getLatestBranding() {
  return latestBranding;
}

export function getLatestPlan() {
  return latestPlan;
}

export function getLatestLabels() {
  return latestLabels;
}

export function getLatestRoles() {
  return latestRoles;
}

export function getLatestCanSign() {
  return latestCanSign;
}

export { applyHeaderBranding };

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
    if (data && data.branding && typeof data.branding === 'object') {
      latestBranding = data.branding;
    }
    if (data && 'plan' in data) {
      latestPlan = data.plan || null;
    }
    if (data && data.labels && typeof data.labels === 'object') {
      latestLabels = data.labels;
    }
    latestRoles = Array.isArray(data?.roles) ? data.roles : null;
    latestCanSign = typeof data?.canSign === 'boolean' ? data.canSign : null;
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
  renderSidebarShell({
    user,
    headerEl,
    features: opts.features ?? latestFeatures,
    branding: opts.branding ?? latestBranding,
    plan: opts.plan ?? latestPlan,
    authFetch,
    onSignOut: signOut,
    onBrandingUpdated: (nextBranding) => {
      latestBranding = nextBranding || null;
    },
  });
}
