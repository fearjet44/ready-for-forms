import { mountThemeToggle } from './theme.js';
import {
  SIGNATURE_IMAGE_ACCEPT,
  dataUrlByteLength,
  fitSignatureSize,
  isSupportedSignatureFile,
} from './sig-image.js';

export const SIDEBAR_STORAGE_KEY = 'r4f-sidebar';
export const DEFAULT_BRAND_NAME = 'Ready 4 Forms';
export const MAX_LOGO_WIDTH = 360;
export const MAX_LOGO_HEIGHT = 140;
export const MAX_LOGO_UPLOAD_BYTES = 240_000;

export const ACCOUNT_NAV_ITEM = Object.freeze({
  id: 'account',
  label: 'Account',
  href: '/account.html',
  icon: 'account',
});

export function normalizeSidebarState(value) {
  return value === 'collapsed' ? 'collapsed' : 'expanded';
}

export function isAutoCollapsePath(pathname = '/') {
  const path = String(pathname || '/');
  return path === '/builder' || path.startsWith('/builder/');
}

export function resolveInitialSidebarState({
  pathname = typeof location !== 'undefined' ? location.pathname : '/',
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
} = {}) {
  if (isAutoCollapsePath(pathname)) return 'collapsed';
  if (!storage) return 'expanded';
  try {
    return normalizeSidebarState(storage.getItem(SIDEBAR_STORAGE_KEY));
  } catch {
    return 'expanded';
  }
}

export function toggleSidebarState(current) {
  return normalizeSidebarState(current) === 'collapsed' ? 'expanded' : 'collapsed';
}

export function matchNavItem(item, pathname = '/') {
  const path = String(pathname || '/');
  const id = item?.id;
  const href = String(item?.href || '/');
  if (id === 'forms' || href === '/') {
    return path === '/' || path === '/index.html' || path === '/fill.html' || path.startsWith('/forms/');
  }
  if (id === 'vault') {
    return path === '/vault' || path.startsWith('/vault/');
  }
  if (href.endsWith('.html')) {
    return path === href;
  }
  const cleanDir = href.endsWith('/') ? href.slice(0, -1) : href;
  return path === cleanDir || path.startsWith(`${cleanDir}/`);
}

export function buildNavSections(user, features = null, plan = null) {
  if (!user) return [];
  const isSolo = plan === 'solo';
  const workspaceItems = [{ id: 'forms', label: 'Forms', href: '/', icon: 'forms' }];
  if (features?.batch !== false) {
    workspaceItems.push({ id: 'batch', label: 'Batch', href: '/batch/', icon: 'batch' });
  }
  workspaceItems.push({ id: 'records', label: 'Records', href: '/records/', icon: 'records' });
  if (features?.logbook !== false) {
    workspaceItems.push({ id: 'logbook', label: 'Logbook', href: '/logbook/', icon: 'logbook' });
  }
  if (isSolo || (typeof user.canSign === 'boolean' ? user.canSign : user.role !== 'viewer')) {
    workspaceItems.push({ id: 'guest-links', label: 'Guest Links', href: '/guest-links/', icon: 'guest-links' });
  }

  const sections = [{ id: 'workspace', label: 'Workspace', items: workspaceItems }];

  if (isSolo || user.role === 'admin') {
    const adminItems = [{ id: 'configure', label: 'Configure', href: '/configure/', icon: 'configure' }];
    if (!isSolo) {
      adminItems.push({ id: 'admin', label: 'Admin', href: '/admin/', icon: 'admin' });
    }
    sections.push(
      {
        id: 'form-studio',
        label: 'Form Studio',
        items: [
          { id: 'vault', label: 'Forms Vault', href: '/vault/', icon: 'vault' },
          { id: 'builder', label: 'Visual Builder', href: '/builder/', icon: 'builder' },
          { id: 'delivery', label: 'Delivery', href: '/delivery/', icon: 'delivery' },
        ],
      },
      {
        id: 'administration',
        label: 'Administration',
        items: adminItems,
      },
    );
  }

  return sections;
}

export function findActiveNavItem(user, features = null, pathname = '/', plan = null) {
  if (!user) return null;
  if (matchNavItem(ACCOUNT_NAV_ITEM, pathname)) {
    return { sectionLabel: 'Account', item: ACCOUNT_NAV_ITEM };
  }
  for (const section of buildNavSections(user, features, plan)) {
    for (const item of section.items) {
      if (matchNavItem(item, pathname)) {
        return { sectionLabel: section.label, item };
      }
    }
  }
  return null;
}

export function userInitials(displayName) {
  const words = String(displayName || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return 'U';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0] || ''}${words[words.length - 1][0] || ''}`.toUpperCase();
}

/** Resize & normalize a picked logo file to a transparent-preserving PNG data URL under MAX_LOGO_UPLOAD_BYTES. */
export async function imageFileToLogoPng(file) {
  if (!isSupportedSignatureFile(file)) {
    throw new Error('Choose a PNG, JPEG, WebP, or GIF logo image.');
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read that logo image file.'));
      el.src = objectUrl;
    });
    const base = fitSignatureSize(img.naturalWidth || img.width, img.naturalHeight || img.height, MAX_LOGO_WIDTH, MAX_LOGO_HEIGHT);
    if (!base) throw new Error('Logo image has invalid dimensions.');

    let { width, height } = base;
    for (let pass = 0; pass < 5; pass++) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/png');
      if (dataUrlByteLength(dataUrl) <= MAX_LOGO_UPLOAD_BYTES) return dataUrl;
      width = Math.max(1, Math.round(width * 0.75));
      height = Math.max(1, Math.round(height * 0.75));
    }
    throw new Error('Logo image is still too large after resizing; choose a smaller image.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_SHAPES = {
  forms: [
    ['rect', { x: '4', y: '3', width: '16', height: '18', rx: '2' }],
    ['path', { d: 'M8 8h8M8 12h8M8 16h5' }],
  ],
  batch: [
    ['path', { d: 'M12 3 3 8l9 5 9-5-9-5Z' }],
    ['path', { d: 'm3 12 9 5 9-5' }],
    ['path', { d: 'm3 16 9 5 9-5' }],
  ],
  records: [
    ['rect', { x: '3', y: '4', width: '18', height: '4', rx: '1' }],
    ['path', { d: 'M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8' }],
    ['path', { d: 'M9 13h6' }],
  ],
  logbook: [
    ['path', { d: 'M4 5a2 2 0 0 1 2-2h13v18H6a2 2 0 0 1-2-2V5Z' }],
    ['path', { d: 'M8 7h7M8 11h7M6 17h13' }],
  ],
  'guest-links': [
    ['path', { d: 'M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1.5 1.5' }],
    ['path', { d: 'M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1.5-1.5' }],
  ],
  vault: [
    ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.5' }],
  ],
  builder: [
    ['path', { d: 'M4 6h16M4 12h16M4 18h16' }],
    ['circle', { cx: '9', cy: '6', r: '2' }],
    ['circle', { cx: '15', cy: '12', r: '2' }],
    ['circle', { cx: '10', cy: '18', r: '2' }],
  ],
  delivery: [
    ['path', { d: 'M21 3 10 14' }],
    ['path', { d: 'M21 3 14 21l-4-7-7-4 18-7Z' }],
  ],
  configure: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.74 0-1.25.4-1.51 1Z' }],
  ],
  admin: [
    ['path', { d: 'M12 3 5 6v6c0 4.5 3 8 7 9 4-1 7-4.5 7-9V6l-7-3Z' }],
    ['path', { d: 'm9.5 12 1.8 1.8 3.4-3.6' }],
  ],
  account: [
    ['circle', { cx: '12', cy: '8', r: '3.5' }],
    ['path', { d: 'M5 19.5a7 7 0 0 1 14 0' }],
  ],
  logo: [
    ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
    ['circle', { cx: '8.5', cy: '9', r: '1.5' }],
    ['path', { d: 'm21 16-5-5-5 5-3-3-5 5' }],
  ],
  signout: [
    ['path', { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4' }],
    ['path', { d: 'm16 17 5-5-5-5M21 12H9' }],
  ],
  chevron: [['path', { d: 'm15 6-6 6 6 6' }]],
  menu: [['path', { d: 'M4 7h16M4 12h16M4 17h16' }]],
  close: [['path', { d: 'M6 6l12 12M18 6 6 18' }]],
};

function createIcon(doc, name, className = 'sidebar-icon') {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);
  for (const [tag, attrs] of ICON_SHAPES[name] || ICON_SHAPES.forms) {
    const child = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) child.setAttribute(k, v);
    svg.append(child);
  }
  return svg;
}

function el(doc, tag, props = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue;
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k.startsWith('aria-') || k === 'style' || k === 'title' || k === 'href' || k === 'id' || k === 'type' || k === 'alt' || k === 'src') {
      node.setAttribute(k, String(v));
    } else {
      node[k] = v;
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c != null) node.append(c);
  }
  return node;
}

function buildBrandAnchorChildren(doc, branding, { textClass, imgClass, markClass }) {
  const brandName = branding?.orgName || DEFAULT_BRAND_NAME;
  const nodes = [];
  if (branding?.hasLogo && branding?.logoUrl) {
    nodes.push(
      el(doc, 'img', {
        className: imgClass,
        src: branding.logoUrl,
        alt: brandName,
      }),
    );
  } else if (markClass) {
    nodes.push(el(doc, 'span', { className: markClass, 'aria-hidden': 'true' }));
  }
  nodes.push(el(doc, 'span', { className: textClass, textContent: brandName }));
  return nodes;
}

export function applyHeaderBranding(branding, headerEl = typeof document !== 'undefined' ? document.querySelector('header.top') : null) {
  if (!headerEl) return;
  const doc = headerEl.ownerDocument || document;
  const brandEl = headerEl.querySelector('.brand');
  if (!brandEl) return;
  const hasLogo = Boolean(branding?.hasLogo && branding?.logoUrl);
  brandEl.classList.toggle('has-logo', hasLogo);
  brandEl.replaceChildren(
    ...buildBrandAnchorChildren(doc, branding, {
      textClass: 'brand-label',
      imgClass: 'brand-logo-img',
    }),
  );
}

let shellState = null;

function openBrandingModal(ctx) {
  const { doc } = ctx;
  let modal = doc.getElementById('orgBrandingModal');
  if (!modal) {
    modal = doc.createElement('dialog');
    modal.id = 'orgBrandingModal';
    modal.className = 'gate';
    modal.setAttribute('aria-labelledby', 'orgBrandingTitle');

    const titleEl = el(doc, 'h2', { id: 'orgBrandingTitle', textContent: 'Organization Logo & Name' });
    const descEl = el(doc, 'p', {
      className: 'hint',
      textContent: 'Displayed in the workspace navigation bar, sign-in page, and guest signing links. PNG, JPEG, WebP, or GIF.',
    });
    const previewBox = el(doc, 'div', { id: 'orgBrandingPreviewBox', className: 'branding-preview-box' });
    const statusEl = el(doc, 'div', { id: 'orgBrandingStatus', className: 'status', role: 'status' });
    statusEl.setAttribute('aria-live', 'polite');

    const nameInput = el(doc, 'input', {
      id: 'orgBrandingNameInput',
      type: 'text',
      maxLength: 80,
      placeholder: DEFAULT_BRAND_NAME,
    });
    const fileInput = el(doc, 'input', {
      id: 'orgBrandingFileInput',
      type: 'file',
      accept: SIGNATURE_IMAGE_ACCEPT,
      hidden: true,
    });
    const pickBtn = el(doc, 'button', { type: 'button', className: 'secondary', id: 'orgBrandingPickBtn', textContent: 'Choose Logo File' });
    const removeBtn = el(doc, 'button', { type: 'button', className: 'danger secondary', id: 'orgBrandingRemoveBtn', textContent: 'Remove Logo' });
    const saveBtn = el(doc, 'button', { type: 'submit', id: 'orgBrandingSaveBtn', textContent: 'Save Branding' });
    const closeBtn = el(doc, 'button', { type: 'button', className: 'secondary', id: 'orgBrandingCloseBtn', textContent: 'Close' });

    const form = el(
      doc,
      'form',
      { id: 'orgBrandingForm', noValidate: true },
      el(
        doc,
        'div',
        { className: 'fields', style: 'margin-top: 12px' },
        el(
          doc,
          'div',
          { className: 'field full' },
          el(doc, 'label', { htmlFor: 'orgBrandingNameInput', textContent: 'Organization Display Name (optional)' }),
          nameInput,
        ),
      ),
      fileInput,
      el(
        doc,
        'div',
        { className: 'actions', style: 'margin-top: 14px; justify-content: space-between; flex-wrap: wrap' },
        el(doc, 'div', { className: 'actions', style: 'margin-top: 0' }, pickBtn, removeBtn),
        el(doc, 'div', { className: 'actions', style: 'margin-top: 0' }, closeBtn, saveBtn),
      ),
      statusEl,
    );

    const card = el(
      doc,
      'div',
      { className: 'card' },
      el(doc, 'div', { className: 'micro', textContent: 'Workspace Branding' }),
      titleEl,
      descEl,
      previewBox,
      form,
    );
    modal.append(card);
    doc.body.append(modal);

    const setModalStatus = (kind, text) => {
      statusEl.className = `status${kind ? ` show ${kind}` : ''}`;
      statusEl.textContent = text || '';
    };

    const closeModal = () => {
      if (typeof modal.close === 'function' && modal.open) modal.close();
      else modal.removeAttribute('open');
    };

    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });
    closeBtn.addEventListener('click', closeModal);
    pickBtn.addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      setModalStatus('', '');
      try {
        const dataUrl = await imageFileToLogoPng(file);
        ctx.pendingLogoDataUrl = dataUrl;
        syncBrandingModalView(ctx);
      } catch (err) {
        setModalStatus('err', err?.message || 'Could not process that image.');
      } finally {
        fileInput.value = '';
      }
    });

    removeBtn.addEventListener('click', async () => {
      if (ctx.pendingLogoDataUrl !== undefined && !ctx.branding?.hasLogo) {
        ctx.pendingLogoDataUrl = undefined;
        syncBrandingModalView(ctx);
        setModalStatus('', '');
        return;
      }
      removeBtn.disabled = true;
      saveBtn.disabled = true;
      setModalStatus('', '');
      try {
        const res = await ctx.authFetch('/api/admin/org-settings/logo', { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not remove logo.');
        ctx.pendingLogoDataUrl = undefined;
        ctx.applyUpdatedBranding(data.branding);
        syncBrandingModalView(ctx);
        setModalStatus('ok', 'Organization logo removed.');
      } catch (err) {
        setModalStatus('err', err?.message || 'Could not remove logo.');
      } finally {
        removeBtn.disabled = false;
        saveBtn.disabled = false;
      }
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      saveBtn.disabled = true;
      removeBtn.disabled = true;
      setModalStatus('', '');
      try {
        const payload = { orgName: nameInput.value.trim() || null };
        if (ctx.pendingLogoDataUrl !== undefined) {
          payload.logoDataUrl = ctx.pendingLogoDataUrl;
        }
        const res = await ctx.authFetch('/api/admin/org-settings/branding', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not save branding.');
        ctx.pendingLogoDataUrl = undefined;
        ctx.applyUpdatedBranding(data.branding);
        syncBrandingModalView(ctx);
        setModalStatus('ok', 'Organization branding saved.');
      } catch (err) {
        setModalStatus('err', err?.message || 'Could not save branding.');
      } finally {
        saveBtn.disabled = false;
        removeBtn.disabled = false;
      }
    });
  }

  ctx.pendingLogoDataUrl = undefined;
  const nameInput = doc.getElementById('orgBrandingNameInput');
  const statusEl = doc.getElementById('orgBrandingStatus');
  if (nameInput) nameInput.value = ctx.branding?.orgName || '';
  if (statusEl) {
    statusEl.className = 'status';
    statusEl.textContent = '';
  }
  syncBrandingModalView(ctx);

  if (typeof modal.showModal === 'function') modal.showModal();
  else modal.setAttribute('open', '');
}

function syncBrandingModalView(ctx) {
  const { doc } = ctx;
  const previewBox = doc.getElementById('orgBrandingPreviewBox');
  const removeBtn = doc.getElementById('orgBrandingRemoveBtn');
  if (!previewBox) return;
  const previewSrc = ctx.pendingLogoDataUrl || (ctx.branding?.hasLogo ? ctx.branding.logoUrl : null);
  if (previewSrc) {
    previewBox.replaceChildren(
      el(doc, 'img', {
        className: 'branding-preview-img',
        src: previewSrc,
        alt: ctx.branding?.orgName || DEFAULT_BRAND_NAME,
      }),
    );
  } else {
    previewBox.replaceChildren(el(doc, 'span', { className: 'hint', textContent: 'No organization logo uploaded yet.' }));
  }
  if (removeBtn) {
    removeBtn.hidden = !previewSrc;
  }
}

export function renderSidebarShell({
  user,
  headerEl = typeof document !== 'undefined' ? document.querySelector('header.top') : null,
  features = null,
  branding = null,
  plan = null,
  authFetch = typeof fetch === 'function' ? fetch : null,
  onSignOut = null,
  onBrandingUpdated = null,
} = {}) {
  if (!headerEl || !user) return null;
  const isSolo = plan === 'solo';
  const doc = headerEl.ownerDocument || document;
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  const pathname = win?.location?.pathname || '/';

  doc.body.classList.add('has-sidebar');
  if (!shellState || shellState.doc !== doc) {
    const initialState = resolveInitialSidebarState({
      pathname,
      storage: win?.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null),
    });
    doc.documentElement.dataset.sidebar = initialState;
    shellState = {
      doc,
      branding: branding || null,
      headerEl,
      user,
      features,
      authFetch,
      onSignOut,
      onBrandingUpdated,
      pendingLogoDataUrl: undefined,
      applyUpdatedBranding: (nextBranding) => {
        shellState.branding = nextBranding || null;
        if (typeof shellState.onBrandingUpdated === 'function') {
          shellState.onBrandingUpdated(nextBranding || null);
        }
        renderBrandIntoSidebar(shellState);
        applyHeaderBranding(shellState.branding, shellState.headerEl);
        const logoBtnLabel = doc.querySelector('#sidebarLogoBtn .sidebar-link-label');
        if (logoBtnLabel) {
          logoBtnLabel.textContent = shellState.branding?.hasLogo ? 'Change logo' : 'Upload logo';
        }
      },
    };
  } else {
    shellState.headerEl = headerEl;
    shellState.user = user;
    shellState.features = features;
    if (branding !== null && branding !== undefined) shellState.branding = branding;
    if (authFetch) shellState.authFetch = authFetch;
    if (onSignOut) shellState.onSignOut = onSignOut;
    if (onBrandingUpdated) shellState.onBrandingUpdated = onBrandingUpdated;
  }

  // Remove any legacy horizontal top nav group
  for (const legacy of headerEl.querySelectorAll('.nav-group')) legacy.remove();

  // Ensure mobile menu button + crumb in top utility bar
  let mobileBtn = headerEl.querySelector('.sidebar-mobile-btn');
  if (!mobileBtn) {
    mobileBtn = el(
      doc,
      'button',
      {
        type: 'button',
        className: 'sidebar-mobile-btn',
        'aria-controls': 'appSidebar',
        'aria-expanded': 'false',
        'aria-label': 'Open navigation menu',
      },
      createIcon(doc, 'menu'),
    );
    headerEl.prepend(mobileBtn);
  }

  applyHeaderBranding(shellState.branding, headerEl);

  const activeMatch = findActiveNavItem(user, features, pathname, plan);
  let crumb = headerEl.querySelector('.topbar-crumb');
  if (!crumb) {
    crumb = el(doc, 'span', { className: 'topbar-crumb' });
    const brandAnchor = headerEl.querySelector('.brand');
    if (brandAnchor) brandAnchor.after(crumb);
    else mobileBtn.after(crumb);
  }
  if (activeMatch) {
    crumb.textContent =
      activeMatch.sectionLabel === activeMatch.item.label
        ? activeMatch.item.label
        : `${activeMatch.sectionLabel} / ${activeMatch.item.label}`;
    crumb.hidden = false;
  } else {
    crumb.textContent = '';
    crumb.hidden = true;
  }

  mountThemeToggle(headerEl);

  // Build or reuse backdrop & sidebar DOM
  let backdrop = doc.getElementById('sidebarBackdrop');
  if (!backdrop) {
    backdrop = el(doc, 'div', { id: 'sidebarBackdrop', className: 'sidebar-backdrop', hidden: true });
    doc.body.prepend(backdrop);
  }

  let sidebar = doc.getElementById('appSidebar');
  if (!sidebar) {
    sidebar = el(doc, 'aside', { id: 'appSidebar', className: 'app-sidebar', 'aria-label': 'Primary navigation' });
    doc.body.prepend(sidebar);
  }

  const closeDrawer = ({ restoreFocus = true } = {}) => {
    doc.body.classList.remove('sidebar-drawer-open');
    backdrop.hidden = true;
    mobileBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus && typeof mobileBtn.focus === 'function') mobileBtn.focus();
  };

  const openDrawer = () => {
    doc.body.classList.add('sidebar-drawer-open');
    backdrop.hidden = false;
    mobileBtn.setAttribute('aria-expanded', 'true');
    const firstLink = sidebar.querySelector('.sidebar-link, .sidebar-close-btn');
    if (firstLink && typeof firstLink.focus === 'function') firstLink.focus();
  };

  if (!shellState.listenersBound) {
    shellState.listenersBound = true;
    mobileBtn.addEventListener('click', () => {
      if (doc.body.classList.contains('sidebar-drawer-open')) closeDrawer();
      else openDrawer();
    });
    backdrop.addEventListener('click', () => closeDrawer());
    doc.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && doc.body.classList.contains('sidebar-drawer-open')) {
        closeDrawer();
      }
    });
  }

  const headBrand = el(doc, 'a', {
    id: 'sidebarBrandLink',
    className: 'sidebar-brand',
    href: '/',
    title: shellState.branding?.orgName || DEFAULT_BRAND_NAME,
  });

  const isCollapsed = doc.documentElement.dataset.sidebar === 'collapsed';
  const collapseBtn = el(
    doc,
    'button',
    {
      type: 'button',
      className: 'sidebar-collapse-btn',
      'aria-label': isCollapsed ? 'Expand sidebar' : 'Collapse sidebar',
      'aria-pressed': String(isCollapsed),
      title: isCollapsed ? 'Expand sidebar' : 'Collapse sidebar',
    },
    createIcon(doc, 'chevron', 'sidebar-collapse-icon'),
  );
  collapseBtn.addEventListener('click', () => {
    const next = toggleSidebarState(doc.documentElement.dataset.sidebar);
    doc.documentElement.dataset.sidebar = next;
    collapseBtn.setAttribute('aria-label', next === 'collapsed' ? 'Expand sidebar' : 'Collapse sidebar');
    collapseBtn.setAttribute('aria-pressed', String(next === 'collapsed'));
    collapseBtn.setAttribute('title', next === 'collapsed' ? 'Expand sidebar' : 'Collapse sidebar');
    if (!isAutoCollapsePath(win?.location?.pathname || '/')) {
      try {
        win?.localStorage?.setItem(SIDEBAR_STORAGE_KEY, next);
      } catch {
        // Persistence is best-effort (private mode / storage disabled); the toggle still applies in-memory.
      }
    }
  });

  const closeBtn = el(
    doc,
    'button',
    {
      type: 'button',
      className: 'sidebar-close-btn',
      'aria-label': 'Close navigation menu',
    },
    createIcon(doc, 'close'),
  );
  closeBtn.addEventListener('click', () => closeDrawer());

  const head = el(doc, 'div', { className: 'sidebar-head' }, headBrand, collapseBtn, closeBtn);

  const nav = el(doc, 'nav', { className: 'sidebar-nav', 'aria-label': 'Workspace sections' });
  for (const section of buildNavSections(user, features, plan)) {
    const label = el(doc, 'div', { className: 'sidebar-section-label', textContent: section.label });
    const sectionBox = el(doc, 'div', { className: 'sidebar-section' }, label);
    for (const item of section.items) {
      const active = matchNavItem(item, pathname);
      const link = el(
        doc,
        'a',
        {
          className: active ? 'sidebar-link active' : 'sidebar-link',
          href: item.href,
          title: item.label,
          ...(active ? { 'aria-current': 'page' } : {}),
        },
        createIcon(doc, item.icon),
        el(doc, 'span', { className: 'sidebar-link-label', textContent: item.label }),
      );
      link.addEventListener('click', () => {
        if (doc.body.classList.contains('sidebar-drawer-open')) closeDrawer({ restoreFocus: false });
      });
      sectionBox.append(link);
    }
    nav.append(sectionBox);
  }

  const accountActive = matchNavItem(ACCOUNT_NAV_ITEM, pathname);
  const accountLink = el(
    doc,
    'a',
    {
      className: accountActive ? 'sidebar-link active' : 'sidebar-link',
      href: ACCOUNT_NAV_ITEM.href,
      title: ACCOUNT_NAV_ITEM.label,
      ...(accountActive ? { 'aria-current': 'page' } : {}),
    },
    createIcon(doc, 'account'),
    el(doc, 'span', { className: 'sidebar-link-label', textContent: ACCOUNT_NAV_ITEM.label }),
  );
  accountLink.addEventListener('click', () => {
    if (doc.body.classList.contains('sidebar-drawer-open')) closeDrawer({ restoreFocus: false });
  });

  const footerItems = [accountLink];
  if (isSolo || user.role === 'admin') {
    const logoLabel = shellState.branding?.hasLogo ? 'Change logo' : 'Upload logo';
    const logoBtn = el(
      doc,
      'button',
      {
        type: 'button',
        id: 'sidebarLogoBtn',
        className: 'sidebar-link sidebar-logo-btn',
        title: logoLabel,
      },
      createIcon(doc, 'logo'),
      el(doc, 'span', { className: 'sidebar-link-label', textContent: logoLabel }),
    );
    logoBtn.addEventListener('click', () => {
      if (doc.body.classList.contains('sidebar-drawer-open')) closeDrawer({ restoreFocus: false });
      openBrandingModal(shellState);
    });
    footerItems.push(logoBtn);
  }

  const signOutBtn = el(
    doc,
    'button',
    {
      type: 'button',
      className: 'sidebar-signout-btn',
      title: 'Sign out',
      'aria-label': 'Sign out',
    },
    createIcon(doc, 'signout'),
    el(doc, 'span', { className: 'sidebar-signout-text', textContent: 'Sign out' }),
  );
  signOutBtn.addEventListener('click', () => {
    if (typeof shellState.onSignOut === 'function') shellState.onSignOut();
  });

  const userMetaChildren = [el(doc, 'div', { className: 'sidebar-user-name', textContent: user.displayName || user.email || 'User' })];
  if (!isSolo) {
    userMetaChildren.push(el(doc, 'div', { className: 'sidebar-user-role', textContent: String(user.role || '').toUpperCase() }));
  }

  const userRow = el(
    doc,
    'div',
    { className: 'sidebar-user-row' },
    el(doc, 'span', { className: 'sidebar-avatar', textContent: userInitials(user.displayName), 'aria-hidden': 'true' }),
    el(doc, 'div', { className: 'sidebar-user-meta' }, ...userMetaChildren),
    signOutBtn,
  );
  footerItems.push(userRow);

  const footer = el(doc, 'div', { className: 'sidebar-footer' }, ...footerItems);
  sidebar.replaceChildren(head, nav, footer);
  renderBrandIntoSidebar(shellState);
  return sidebar;
}

function renderBrandIntoSidebar(ctx) {
  const { doc, branding } = ctx;
  const brandLink = doc.getElementById('sidebarBrandLink');
  if (!brandLink) return;
  const brandName = branding?.orgName || DEFAULT_BRAND_NAME;
  const hasLogo = Boolean(branding?.hasLogo && branding?.logoUrl);
  brandLink.classList.toggle('has-logo', hasLogo);
  brandLink.setAttribute('title', brandName);
  brandLink.replaceChildren(
    ...buildBrandAnchorChildren(doc, branding, {
      textClass: 'sidebar-brand-text',
      imgClass: 'sidebar-logo-img',
      markClass: 'sidebar-brand-mark',
    }),
  );
}
