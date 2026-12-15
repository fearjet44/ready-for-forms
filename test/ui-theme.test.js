import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { silentLogger } from './helpers.js';
import {
  DEFAULT_THEME,
  THEME_COLORS,
  THEME_STORAGE_KEY,
  applyTheme,
  getTheme,
  nextTheme,
  normalizeTheme,
  syncThemeButtons,
  themeButtonAriaLabel,
  themeButtonLabel,
  toggleTheme,
} from '../public/theme.js';

function createMockEnv(initialTheme = null) {
  const store = new Map();
  if (initialTheme !== null) store.set(THEME_STORAGE_KEY, initialTheme);
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  const metaAttrs = { content: '' };
  const btnAttrs = {};
  const btn = {
    textContent: '',
    setAttribute: (k, v) => {
      btnAttrs[k] = v;
    },
    getAttribute: (k) => btnAttrs[k],
  };
  const meta = {
    setAttribute: (k, v) => {
      metaAttrs[k] = v;
    },
    getAttribute: (k) => metaAttrs[k],
  };
  const doc = {
    documentElement: { dataset: { theme: 'dark' } },
    querySelector: (sel) => (sel === 'meta[name="theme-color"]' ? meta : null),
    querySelectorAll: (sel) => (sel === '.theme-btn' ? [btn] : []),
  };
  return { store, storage, doc, meta, btn };
}

const HTML_PAGES = [
  '../public/index.html',
  '../public/login.html',
  '../public/reset-password.html',
  '../public/mfa.html',
  '../public/account.html',
  '../public/fill.html',
  '../public/forms/cdc-attachment-a/index.html',
  '../public/batch/index.html',
  '../public/configure/index.html',
  '../public/vault/index.html',
  '../public/vault/form.html',
  '../public/delivery/index.html',
  '../public/builder/index.html',
  '../public/admin/index.html',
  '../public/records/index.html',
  '../public/logbook/index.html',
  '../public/guest.html',
  '../public/guest-links/index.html',
];

describe('Cockpit Glass theme module and UI contracts', () => {
  it('defaults to dark theme and cycles cleanly between dark and light', () => {
    assert.equal(DEFAULT_THEME, 'dark');
    assert.equal(normalizeTheme(undefined), 'dark');
    assert.equal(normalizeTheme('midnight'), 'dark');
    assert.equal(normalizeTheme('light'), 'light');
    assert.equal(nextTheme('dark'), 'light');
    assert.equal(nextTheme('light'), 'dark');
    assert.match(themeButtonLabel('dark'), /Daylight/);
    assert.match(themeButtonLabel('light'), /Cockpit/);
    assert.match(themeButtonAriaLabel('dark'), /light/i);
    assert.match(themeButtonAriaLabel('light'), /dark/i);
  });

  it('persists theme in localStorage and updates dataset, theme-color meta, and button state', () => {
    const { store, storage, doc, meta, btn } = createMockEnv();
    assert.equal(getTheme({ doc, storage }), 'dark');

    assert.equal(toggleTheme({ doc, storage }), 'light');
    assert.equal(store.get(THEME_STORAGE_KEY), 'light');
    assert.equal(doc.documentElement.dataset.theme, 'light');
    assert.equal(meta.getAttribute('content'), THEME_COLORS.light);
    assert.equal(btn.getAttribute('aria-pressed'), 'true');
    assert.match(btn.textContent, /Cockpit/);

    assert.equal(toggleTheme({ doc, storage }), 'dark');
    assert.equal(store.get(THEME_STORAGE_KEY), 'dark');
    assert.equal(doc.documentElement.dataset.theme, 'dark');
    assert.equal(meta.getAttribute('content'), THEME_COLORS.dark);
    assert.equal(btn.getAttribute('aria-pressed'), 'false');
    assert.match(btn.textContent, /Daylight/);

    applyTheme('light', { doc, storage, persist: false });
    assert.equal(store.get(THEME_STORAGE_KEY), 'dark');
    assert.equal(doc.documentElement.dataset.theme, 'light');

    syncThemeButtons('dark', doc);
    assert.equal(btn.getAttribute('aria-pressed'), 'false');
  });

  it('all HTML pages boot dark cockpit theme via external /theme-init.js without inline scripts', async () => {
    for (const rel of HTML_PAGES) {
      const html = await readFile(new URL(rel, import.meta.url), 'utf8');
      assert.match(html, /<html[^>]*data-theme="dark"/, `${rel} sets dark default on html`);
      assert.match(html, /<script src="\/theme-init\.js"><\/script>/, `${rel} loads external theme-init.js`);
      assert.match(html, /<link rel="stylesheet" href="\/app\.css"/, `${rel} loads shared app.css`);
      // CSP script-src 'self' forbids inline script bodies
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${rel} must not contain inline scripts`);
    }
  });

  it('stylesheets define Cockpit Glass dark/light tokens, light signature pads, and iOS touch ergonomics', async () => {
    const appCss = await readFile(new URL('../public/app.css', import.meta.url), 'utf8');
    const batchCss = await readFile(new URL('../public/batch/batch.css', import.meta.url), 'utf8');

    assert.match(appCss, /html\[data-theme='dark'\]/);
    assert.match(appCss, /html\[data-theme='light'\]/);
    assert.match(appCss, /--pad-bg:\s*#f8fbff/);
    assert.match(appCss, /--pad-bg:\s*#ffffff/);
    assert.match(appCss, /\.sigpad\s*\{[^}]*background:\s*var\(--pad-bg\)/s);
    assert.match(appCss, /font-size:\s*16px/);
    assert.match(appCss, /min-height:\s*44px/);
    assert.match(batchCss, /\.sheet canvas\s*\{\s*display:\s*block;\s*background:\s*#ffffff;/);
    assert.match(batchCss, /\.queue\s*\{[^}]*background:\s*#0b111b/s);
  });

  it('serves theme-init.js, theme.js, and CSS assets with no-store cache headers', async () => {
    const server = createServer({ config: loadConfig({}), logger: silentLogger }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      for (const p of ['/theme-init.js', '/theme.js', '/app.css', '/batch/batch.css', '/builder/builder.css']) {
        const res = await fetch(`${base}${p}`);
        assert.equal(res.status, 200, p);
        assert.equal(res.headers.get('cache-control'), 'no-store', p);
        await res.text();
      }
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
