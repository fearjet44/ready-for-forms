import { json } from '../http.js';
import {
  getOrgMaintenanceSettings,
  getOrgStageRoleOverrides,
  listConfigurableStages,
  updateOrgMaintenanceSettings,
  updateOrgStageRoleOverrides,
} from './org-settings.js';
import { STAGE_ROLES } from './stages.js';

/**
 * Admin MFA-gated routes for organization maintenance settings (`melCalendarBasis` / `melTimeZone`)
 * and per-form configurable stage signers (`stageRoleOverrides`).
 */
export function orgSettingsRoutes({ repo, registry, requireAuth, logger = console }) {
  const adminHuman = (fn) => requireAuth({ roles: ['admin'], allowToken: false, requireAdminMfa: true })(fn);

  async function loadPayload() {
    const [maintenance, stageRoles] = await Promise.all([
      getOrgMaintenanceSettings(repo),
      getOrgStageRoleOverrides(repo, { registry, logger }),
    ]);
    return {
      maintenance,
      stageRoles: {
        overrides: stageRoles.overrides,
        updatedAt: stageRoles.updatedAt,
        updatedBy: stageRoles.updatedBy,
        allowedRoles: [...STAGE_ROLES],
        configurableStages: listConfigurableStages(registry, stageRoles.overrides),
      },
    };
  }

  return [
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
  ];
}
