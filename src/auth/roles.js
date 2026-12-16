/**
 * Pure helpers for workspace-defined roles and capabilities (no I/O).
 */

export const SYSTEM_ROLES = Object.freeze(['admin', 'viewer']);
export const ROLE_SLUG_RE = /^[a-z][a-z0-9_-]{0,39}$/;
export const MAX_ROLE_LABEL_LENGTH = 60;
export const MAX_WORKSPACE_ROLES = 50;

export const DEFAULT_WORKSPACE_ROLES = Object.freeze([
  Object.freeze({ slug: 'admin', label: 'Admin', canSign: true, isSystem: true, sortOrder: 10 }),
  Object.freeze({ slug: 'pilot', label: 'Pilot', canSign: true, isSystem: false, sortOrder: 20 }),
  Object.freeze({ slug: 'mechanic', label: 'Mechanic', canSign: true, isSystem: false, sortOrder: 30 }),
  Object.freeze({ slug: 'viewer', label: 'Viewer', canSign: false, isSystem: true, sortOrder: 900 }),
]);

/** Trim and lowercase a role slug candidate. */
export function normalizeRoleSlug(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** Check whether a string is a valid role slug (`[a-z][a-z0-9_-]{0,39}`). */
export function isValidRoleSlug(slug) {
  return typeof slug === 'string' && ROLE_SLUG_RE.test(slug);
}

/** Derive a valid role slug from a human-friendly label. */
export function slugifyRoleLabel(label) {
  const cleaned = String(label ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!cleaned) return '';
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `r-${cleaned}`;
  return prefixed.slice(0, 40).replace(/[-_]+$/g, '');
}

/** Validate a human-friendly role label (1–60 chars, no ASCII control chars). */
export function validateRoleLabel(label) {
  if (typeof label !== 'string') {
    return { ok: false, error: `Role name must be 1–${MAX_ROLE_LABEL_LENGTH} characters` };
  }
  const clean = label.trim();
  if (!clean || clean.length > MAX_ROLE_LABEL_LENGTH) {
    return { ok: false, error: `Role name must be 1–${MAX_ROLE_LABEL_LENGTH} characters` };
  }
  if (/[\x00-\x1f\x7f]/.test(clean)) {
    return { ok: false, error: 'Role name cannot contain control characters' };
  }
  return { ok: true, value: clean };
}

/** Determine whether a role slug grants signing / operator capabilities. */
export function isSignCapableRole(roleSlug, workspaceRoles = null) {
  const slug = normalizeRoleSlug(roleSlug);
  if (!slug) return false;
  if (slug === 'admin') return true;
  if (slug === 'viewer') return false;
  if (Array.isArray(workspaceRoles)) {
    const found = workspaceRoles.find((r) => r?.slug === slug);
    return found ? Boolean(found.canSign) : false;
  }
  return true;
}

/** Return slugs from workspace roles that have `canSign === true`. */
export function signCapableRoleSlugs(workspaceRoles = DEFAULT_WORKSPACE_ROLES) {
  const list = Array.isArray(workspaceRoles) ? workspaceRoles : DEFAULT_WORKSPACE_ROLES;
  return list.filter((r) => Boolean(r?.canSign)).map((r) => r.slug);
}

/** Return slugs from workspace roles eligible for self-registration (non-admin). */
export function selfRegistrationRoleSlugs(workspaceRoles = DEFAULT_WORKSPACE_ROLES) {
  const list = Array.isArray(workspaceRoles) ? workspaceRoles : DEFAULT_WORKSPACE_ROLES;
  return list.filter((r) => r?.slug && r.slug !== 'admin').map((r) => r.slug);
}
