import { hashToken } from '../auth/crypto.js';
import { MAX_AGENT_FORM_JSON_BYTES } from '../forms/agent-forms-service.js';
import { eq, json, readRaw } from '../http.js';
import { createMcpServer, MCP_ALLOWED_SCOPES, MCP_SUPPORTED_PROTOCOL_VERSIONS } from './server.js';

const MAX_MCP_BODY_BYTES = 262_144; // 256 KB
const MAX_BAD_MCP_ATTEMPTS = 10;
const BEARER_RE = /^Bearer\s+(\S+)$/i;

/**
 * Streamable HTTP MCP endpoint (`/api/mcp`). Bearer API tokens only (sessions refused).
 */
export function mcpRoutes({ repo, registry, authService, config, version = 'unknown', limited, recentCount }) {
  const mcpServer = createMcpServer({ repo, registry, config, version });

  const methodNotAllowed = async () =>
    json(
      405,
      { error: 'Streamable HTTP MCP endpoint accepts POST JSON-RPC 2.0 requests only' },
      { Allow: 'POST' },
    );

  return [
    [
      'POST',
      /^\/api\/mcp$/,
      async ({ req, ip }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });

        const rlKey = `mcpbad:${ip}`;
        if (recentCount(rlKey) >= MAX_BAD_MCP_ATTEMPTS) {
          return json(429, { error: 'Too many invalid MCP authentication attempts – try again later', throttled: true });
        }

        const header = String(req.headers.authorization || '');
        const bearer = BEARER_RE.exec(header)?.[1] || '';
        let principal = null;
        if (bearer && config?.formsAgent?.tokenSha256 && eq(hashToken(bearer), config.formsAgent.tokenSha256)) {
          principal = {
            type: 'forms_agent_token',
            user: null,
            scopes: ['forms:read', 'forms:write'],
            apiToken: null,
          };
        } else if (bearer) {
          principal = await authService.authenticateRequest(req);
        }

        if (!principal || (principal.type !== 'token' && principal.type !== 'forms_agent_token')) {
          limited(rlKey, MAX_BAD_MCP_ATTEMPTS);
          return json(401, { error: 'Bearer API token required' }, { 'WWW-Authenticate': 'Bearer' });
        }

        if (!MCP_ALLOWED_SCOPES.some((s) => principal.scopes.includes(s))) {
          return json(403, {
            error: 'This token lacks an MCP scope (records:read, forms:read, forms:write, batch:read, or bot:read).',
            code: 'insufficient_scope',
          });
        }

        const canWriteForms =
          principal.type === 'forms_agent_token' ||
          (principal.scopes.includes('forms:write') && principal.user?.role === 'admin');
        const maxBodyBytes = canWriteForms ? MAX_AGENT_FORM_JSON_BYTES : MAX_MCP_BODY_BYTES;

        let rawBytes;
        try {
          rawBytes = await readRaw(req, maxBodyBytes);
        } catch (err) {
          if (err.status === 413) {
            return json(413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'MCP request body too large' } });
          }
          throw err;
        }

        let msg;
        try {
          msg = JSON.parse(rawBytes.toString('utf8'));
        } catch {
          return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        }

        const hdrVersion = String(req.headers['mcp-protocol-version'] || '').trim();
        const out = await mcpServer.handleMessage(msg, principal);
        const negotiated =
          hdrVersion && MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(hdrVersion) ? hdrVersion : out.protocolVersion;

        if (out.notification) {
          return {
            status: 202,
            headers: {
              'Cache-Control': 'no-store',
              'MCP-Protocol-Version': negotiated,
            },
            body: '',
          };
        }

        return json(200, out.response, { 'MCP-Protocol-Version': negotiated });
      },
      { raw: true },
    ],
    ['GET', /^\/api\/mcp$/, methodNotAllowed],
    ['DELETE', /^\/api\/mcp$/, methodNotAllowed],
  ];
}
