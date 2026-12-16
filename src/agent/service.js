import { isSignCapableRole } from '../auth/roles.js';
import {
  agentInvitePrefix,
  API_TOKEN_SCOPES,
  apiTokenPrefix,
  DEFAULT_AGENT_SCOPES,
  generateAgentInviteCode,
  generateApiToken,
  hashToken,
} from '../auth/crypto.js';
import { buildAgentCurlExample, buildAgentSetupPrompt, PROMPT_TEMPLATE_VERSION } from './prompt.js';

const httpError = (status, message, code, extra = {}) =>
  Object.assign(new Error(message), { status, expose: true, ...(code ? { code } : {}), ...extra });

export function computeInviteStatus(invite, nowMs = Date.now()) {
  if (invite.revokedAt) return 'revoked';
  if (invite.consumedAt) return 'consumed';
  if (invite.expiresAt && new Date(invite.expiresAt).getTime() <= nowMs) return 'expired';
  return 'pending';
}

function normalizeUrlBase(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

function cleanAgentName(raw) {
  const s = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim();
  if (!s) return 'AI Agent';
  return s.slice(0, 64);
}

/**
 * Single-use agent invite lifecycle & BotComms-style self-registration service.
 */
export function createAgentService({ repo, clock = () => new Date() }) {
  const withStatus = (invite, nowMs = clock().getTime()) =>
    invite && {
      ...invite,
      status: computeInviteStatus(invite, nowMs),
    };

  async function createInvite({
    label = 'AI Agent',
    scopes = null,
    ttlMinutes = 15,
    userId = null,
    tokenExpiresInDays = null,
    baseUrl = '',
    actorUserId = null,
  } = {}) {
    const cleanLabel = String(label ?? '').trim() || 'AI Agent';
    if (cleanLabel.length > 80) {
      throw httpError(400, 'Invite label must be 1–80 characters', 'invalid_label');
    }

    const targetId = Number(userId ?? actorUserId);
    const targetUser = Number.isInteger(targetId) && targetId > 0 ? await repo.getUser(targetId) : null;
    if (!targetUser) throw httpError(404, 'User not found', 'not_found');
    if (!targetUser.active) throw httpError(409, 'Cannot create an invite for an inactive user', 'inactive_user');

    const workspaceRoles = repo.listWorkspaceRoles ? await repo.listWorkspaceRoles() : null;
    const canPrepare = isSignCapableRole(targetUser.role, workspaceRoles);
    const defaultForUser = canPrepare
      ? [...DEFAULT_AGENT_SCOPES]
      : DEFAULT_AGENT_SCOPES.filter((s) => s !== 'batch:prepare');
    const chosenScopes = scopes == null ? defaultForUser : scopes;
    if (!Array.isArray(chosenScopes) || chosenScopes.length === 0) {
      throw httpError(400, 'Select at least one scope', 'invalid_scopes');
    }
    const uniqueScopes = [...new Set(chosenScopes.map((s) => String(s).trim()).filter(Boolean))];
    if (!uniqueScopes.length) throw httpError(400, 'Select at least one scope', 'invalid_scopes');
    for (const s of uniqueScopes) {
      if (!API_TOKEN_SCOPES.includes(s)) {
        throw httpError(400, `Invalid token scope "${s}"`, 'invalid_scopes');
      }
    }
    if (uniqueScopes.includes('batch:prepare') && !canPrepare) {
      throw httpError(400, 'batch:prepare invites require a user with a signing-capable role', 'invalid_target_role');
    }

    const ttl = Number(ttlMinutes);
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440) {
      throw httpError(400, 'ttlMinutes must be an integer between 1 and 1440', 'invalid_ttl');
    }

    let cleanTokenDays = null;
    if (tokenExpiresInDays !== undefined && tokenExpiresInDays !== null && tokenExpiresInDays !== '') {
      const days = Number(tokenExpiresInDays);
      if (!Number.isInteger(days) || days < 1 || days > 3650) {
        throw httpError(400, 'tokenExpiresInDays must be an integer between 1 and 3650', 'invalid_expiry');
      }
      cleanTokenDays = days;
    }

    const now = clock();
    const expiresAt = new Date(now.getTime() + ttl * 60_000).toISOString();
    const rawCode = generateAgentInviteCode();
    const invite = await repo.createAgentInvite({
      codeSha256: hashToken(rawCode),
      codePrefix: agentInvitePrefix(rawCode),
      scopes: uniqueScopes,
      label: cleanLabel,
      targetUserId: targetUser.id,
      createdByUserId: actorUserId,
      expiresAt,
      tokenExpiresInDays: cleanTokenDays,
    });

    await repo.appendAudit({
      actorUserId,
      action: 'agent_invite.create',
      entityType: 'agent_invite',
      entityId: String(invite.id),
      details: {
        codePrefix: invite.codePrefix,
        targetUserId: targetUser.id,
        label: invite.label,
        scopes: invite.scopes,
        expiresAt: invite.expiresAt,
        tokenExpiresInDays: invite.tokenExpiresInDays,
      },
    });

    const origin = normalizeUrlBase(baseUrl);
    const registerUrl = `${origin}/api/agent/register`;
    const mcpUrl = `${origin}/api/mcp`;
    const apiBaseUrl = `${origin}/api`;

    return {
      invite: withStatus(invite, now.getTime()),
      code: rawCode,
      register_url: registerUrl,
      mcp_url: mcpUrl,
      api_base_url: apiBaseUrl,
      curl_example: buildAgentCurlExample({ registerUrl, code: rawCode }),
      agent_prompt: buildAgentSetupPrompt({
        baseUrl: origin,
        registerUrl,
        mcpUrl,
        apiBaseUrl,
        code: rawCode,
        scopes: invite.scopes,
        label: invite.label,
        expiresAt: invite.expiresAt,
      }),
      prompt_version: PROMPT_TEMPLATE_VERSION,
    };
  }

  async function listInvites() {
    const nowMs = clock().getTime();
    const rows = await repo.listAgentInvites();
    return rows.map((row) => withStatus(row, nowMs));
  }

  async function revokeInvite(id, { actorUserId = null } = {}) {
    const inviteId = Number(id);
    if (!Number.isInteger(inviteId) || inviteId <= 0) {
      throw httpError(400, 'Invalid invite ID', 'invalid_id');
    }
    const now = clock();
    const invite = await repo.revokeAgentInvite(inviteId, now.toISOString());
    await repo.appendAudit({
      actorUserId,
      action: 'agent_invite.revoke',
      entityType: 'agent_invite',
      entityId: String(invite.id),
      details: { codePrefix: invite.codePrefix, label: invite.label },
    });
    return withStatus(invite, now.getTime());
  }

  async function redeemInvite({ code, agentName, baseUrl = '' } = {}) {
    const cleanCode = String(code ?? '').trim();
    if (!cleanCode) {
      throw httpError(400, 'Invite code is required', 'code_required');
    }
    const agent = cleanAgentName(agentName);
    const rawToken = generateApiToken();
    const prefix = apiTokenPrefix(rawToken);
    const sha = hashToken(rawToken);
    const nowIso = clock().toISOString();

    let out;
    try {
      out = await repo.redeemAgentInvite({
        codeSha256: hashToken(cleanCode),
        now: nowIso,
        agentName: agent,
        tokenPrefix: prefix,
        tokenSha256: sha,
      });
    } catch (err) {
      try {
        await repo.appendAudit({
          actorUserId: null,
          action: 'agent_invite.redeem_rejected',
          entityType: 'agent_invite',
          entityId: null,
          details: { reason: err.code || 'rejected', status: err.status || 400 },
        });
      } catch {
        // Never mask redemption error with secondary audit error.
      }
      throw err;
    }

    const origin = normalizeUrlBase(baseUrl);
    const scopes = out.tokenRecord.scopes || [];
    const hasBatchRead = scopes.includes('batch:read') || scopes.includes('bot:read');

    return {
      ok: true,
      token: rawToken,
      token_type: 'Bearer',
      token_id: out.tokenRecord.id,
      token_prefix: out.tokenRecord.tokenPrefix,
      agent_name: agent,
      scopes,
      expires_at: out.tokenRecord.expiresAt,
      workspace: {
        base_url: origin,
        health_url: `${origin}/healthz`,
        api_base_url: `${origin}/api`,
        records_url: `${origin}/api/records`,
        forms_url: `${origin}/api/forms`,
        mcp_url: `${origin}/api/mcp`,
        mcp_transport: 'streamable-http',
        signing_authority: false,
      },
      capabilities: {
        read_records: scopes.includes('records:read'),
        verify_pdfs: scopes.includes('records:read'),
        read_forms: scopes.includes('forms:read'),
        write_forms: scopes.includes('forms:write'),
        read_batches: hasBatchRead,
        prepare_batches: scopes.includes('batch:prepare'),
        place_batches: scopes.includes('batch:prepare'),
        preview_batches: hasBatchRead || scopes.includes('batch:prepare'),
        download_batch_pdfs: scopes.includes('batch:download') || hasBatchRead,
        can_sign: false,
        can_approve: false,
        can_void: false,
      },
      mcp_config_example: {
        type: 'http',
        url: `${origin}/api/mcp`,
        headers: {
          Authorization: 'Bearer <R4F_TOKEN>',
        },
      },
    };
  }

  return {
    createInvite,
    listInvites,
    revokeInvite,
    redeemInvite,
  };
}
