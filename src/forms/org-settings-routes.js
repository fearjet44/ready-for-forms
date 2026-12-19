import { signCapableRoleSlugs } from '../auth/roles.js';
import { json } from '../http.js';
import {
  getOrgBrandingSettings,
  getOrgCrewSettings,
  getOrgLabelSettings,
  getOrgLogoBinary,
  getOrgMaintenanceSettings,
  getOrgStageRoleOverrides,
  getOrgTimeZoneSettings,
  listConfigurableStages,
  resolveCrewPickList,
  updateOrgBrandingSettings,
  updateOrgCrewSettings,
  updateOrgLabelSettings,
  updateOrgMaintenanceSettings,
  updateOrgStageRoleOverrides,
  updateOrgTimeZoneSettings,
} from './org-settings.js';
import { STAGE_ROLES } from './stages.js';

/**
 * Admin MFA-gated routes for organization maintenance settings (`melCalendarBasis` / `melTimeZone`),
 * per-form configurable stage signers (`stageRoleOverrides`), crew roster, and organization branding.
 */
export function orgSettingsRoutes({ repo, registry, requireAuth, logger = console, config = null }) {
  const adminHuman = (fn) => requireAuth({ roles: ['admin'], allowToken: false, requireAdminMfa: true })(fn);
  const fallbackTimeZone = config?.batch?.defaultTimeZone ?? null;

  async function loadPayload() {
    const workspaceRoles = repo?.listWorkspaceRoles ? await repo.listWorkspaceRoles() : null;
    const signRoles = workspaceRoles ? signCapableRoleSlugs(workspaceRoles) : [...STAGE_ROLES];
    const [maintenance, stageRoles, crewSettings, effectiveCrew, branding, labels, timezone] = await Promise.all([
      getOrgMaintenanceSettings(repo),
      getOrgStageRoleOverrides(repo, { registry, logger, allowedRoles: signRoles }),
      getOrgCrewSettings(repo),
      resolveCrewPickList(repo),
      getOrgBrandingSettings(repo),
      getOrgLabelSettings(repo),
      getOrgTimeZoneSettings(repo, { fallbackTimeZone }),
    ]);
    const roleLabels = workspaceRoles
      ? Object.fromEntries(workspaceRoles.map((r) => [r.slug, r.label]))
      : Object.fromEntries(STAGE_ROLES.map((r) => [r, r]));
    return {
      maintenance,
      stageRoles: {
        overrides: stageRoles.overrides,
        updatedAt: stageRoles.updatedAt,
        updatedBy: stageRoles.updatedBy,
        allowedRoles: signRoles,
        roleLabels,
        configurableStages: listConfigurableStages(registry, stageRoles.overrides, signRoles),
      },
      crew: {
        ...crewSettings,
        effectiveCrew,
      },
      branding,
      labels,
      timezone,
    };
  }

  return [
    [
      'GET',
      /^\/api\/org\/logo$/,
      async () => {
        const logo = await getOrgLogoBinary(repo);
        if (!logo) return json(404, { error: 'No organization logo configured' });
        return {
          status: 200,
          headers: {
            'Content-Type': logo.mimeType,
            'Cache-Control': 'public, max-age=3600',
            ETag: `"${logo.sha256}"`,
          },
          body: logo.bytes,
        };
      },
    ],
    ['GET', /^\/api\/admin\/org-settings$/, adminHuman(async () => json(200, await loadPayload()))],
    [
      'PATCH',
      /^\/api\/admin\/org-settings\/maintenance$/,
      adminHuman(async ({ auth, body }) => {
        await updateOrgMaintenanceSettings(repo, {
          melCalendarBasis: body?.melCalendarBasis,
          melTimeZone: body?.melTimeZone,
          actorUserId: auth.user.id,
        });
        return json(200, await loadPayload());
      }),
    ],
    [
      'PUT',
      /^\/api\/admin\/org-settings\/stage-roles$/,
      adminHuman(async ({ auth, body }) => {
        await updateOrgStageRoleOverrides(repo, registry, body, {
          actorUserId: auth.user.id,
          logger,
        });
        return json(200, await loadPayload());
      }),
    ],
    [
      'PUT',
      /^\/api\/admin\/org-settings\/crew$/,
      adminHuman(async ({ auth, body }) => {
        await updateOrgCrewSettings(repo, {
          entries: body?.entries,
          includeActiveUsers: body?.includeActiveUsers ?? true,
          actorUserId: auth.user.id,
        });
        return json(200, await loadPayload());
      }),
    ],
    [
      'PUT',
      /^\/api\/admin\/org-settings\/branding$/,
      adminHuman(async ({ auth, body }) => {
        const branding = await updateOrgBrandingSettings(repo, {
          orgName: body?.orgName,
          logoDataUrl: body?.logoDataUrl,
          removeLogo: Boolean(body?.removeLogo),
          actorUserId: auth.user.id,
        });
        return json(200, { branding });
      }),
    ],
    [
      'DELETE',
      /^\/api\/admin\/org-settings\/logo$/,
      adminHuman(async ({ auth }) => {
        const branding = await updateOrgBrandingSettings(repo, {
          removeLogo: true,
          actorUserId: auth.user.id,
        });
        return json(200, { branding });
      }),
    ],
    [
      'PUT',
      /^\/api\/admin\/org-settings\/labels$/,
      adminHuman(async ({ auth, body }) => {
        const labels = await updateOrgLabelSettings(repo, {
          batchEyebrow: body?.batchEyebrow,
          batchTitle: body?.batchTitle,
          batchDescription: body?.batchDescription,
          actorUserId: auth.user.id,
        });
        return json(200, { labels });
      }),
    ],
    [
      'PUT',
      /^\/api\/admin\/org-settings\/timezone$/,
      adminHuman(async ({ auth, body }) => {
        const rawTz = body?.timeZone !== undefined ? body.timeZone : body?.timezone;
        const timezone = await updateOrgTimeZoneSettings(repo, {
          timeZone: rawTz ?? null,
          actorUserId: auth.user.id,
          fallbackTimeZone,
        });
        return json(200, { timezone });
      }),
    ],
  ];
}
