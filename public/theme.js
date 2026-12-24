export const THEME_STORAGE_KEY = 'r4f-theme';
export const DEFAULT_THEME = 'dark';
export const THEME_COLORS = Object.freeze({
  dark: '#0b111b',
  light: '#eef2f7',
});

export function normalizeTheme(value) {
  return value === 'light' ? 'light' : 'dark';
}

export function nextTheme(current) {
  return normalizeTheme(current) === 'dark' ? 'light' : 'dark';
}

export function themeButtonLabel(current) {
  return normalizeTheme(current) === 'dark' ? '☀ Daylight' : '☾ Cockpit';
}

export function themeButtonAriaLabel(current) {
  return normalizeTheme(current) === 'dark'
    ? 'Switch to light daylight theme'
    : 'Switch to dark cockpit theme';
}

function readStoredTheme(storage) {
  if (!storage) return null;
  try {
    return storage.getItem(THEME_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function getTheme({ doc = typeof document !== 'undefined' ? document : null, storage = typeof localStorage !== 'undefined' ? localStorage : null } = {}) {
  const stored = readStoredTheme(storage);
  if (stored === 'light' || stored === 'dark') return stored;
  return normalizeTheme(doc?.documentElement?.dataset?.theme);
}

export function syncThemeButtons(theme, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc?.querySelectorAll) return;
  const current = normalizeTheme(theme);
  const label = themeButtonLabel(current);
  const aria = themeButtonAriaLabel(current);
  for (const btn of doc.querySelectorAll('.theme-btn')) {
    btn.textContent = label;
    btn.setAttribute('aria-label', aria);
    btn.setAttribute('aria-pressed', String(current === 'light'));
  }
}

export function applyTheme(
  theme,
  { doc = typeof document !== 'undefined' ? document : null, storage = typeof localStorage !== 'undefined' ? localStorage : null, persist = true } = {},
) {
  const next = normalizeTheme(theme);
  if (doc?.documentElement) {
    doc.documentElement.dataset.theme = next;
  }
  const meta = doc?.querySelector?.('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', THEME_COLORS[next]);
  }
  if (persist && storage) {
    try {
      storage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Persistence is best-effort (private mode / storage disabled); the theme still applies for this page.
    }
  }
  syncThemeButtons(next, doc);
  return next;
}

export function toggleTheme(opts = {}) {
  return applyTheme(nextTheme(getTheme(opts)), opts);
}

export function createThemeToggle(opts = {}) {
  const doc = opts.doc ?? document;
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = 'theme-btn';
  const current = getTheme(opts);
  btn.textContent = themeButtonLabel(current);
  btn.setAttribute('aria-label', themeButtonAriaLabel(current));
  btn.setAttribute('aria-pressed', String(current === 'light'));
  btn.addEventListener('click', () => toggleTheme(opts));
  return btn;
}

let storageListenerBound = false;

export function mountThemeToggle(headerEl = typeof document !== 'undefined' ? document.querySelector('header.top') : null, opts = {}) {
  const doc = opts.doc ?? (typeof document !== 'undefined' ? document : null);
  const win = opts.win ?? (typeof window !== 'undefined' ? window : null);
  if (!headerEl || !doc) return null;

  let btn = headerEl.querySelector('.theme-btn');
  if (!btn) {
    btn = createThemeToggle({ ...opts, doc });
    headerEl.append(btn);
  }
  if (!storageListenerBound && win?.addEventListener) {
    storageListenerBound = true;
    win.addEventListener('storage', (e) => {
      if (e.key === THEME_STORAGE_KEY) {
        applyTheme(e.newValue, { ...opts, doc, persist: false });
      }
    });
  }
  applyTheme(getTheme({ ...opts, doc }), { ...opts, doc, persist: false });
  return btn;
}
