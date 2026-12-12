export const PROMPT_TEMPLATE_VERSION = '1';

export function buildAgentCurlExample({ registerUrl, code }) {
  return `curl -sS -X POST "${registerUrl}" -H "Content-Type: application/json" -d '{"code":"${code}","agent_name":"my-agent"}'`;
}

export function buildAgentSetupPrompt({
  baseUrl,
  registerUrl,
  mcpUrl,
  apiBaseUrl,
  code,
  scopes,
  label,
  expiresAt,
}) {
  const scopeList = Array.isArray(scopes) && scopes.length ? scopes.join(', ') : 'records:read, forms:read, batch:read, bot:read';
  return [
    `Connect to my Ready 4 Forms workspace (${baseUrl}) using this one-time, single-use registration invite:`,
    '',
    `- Invite label: ${label}`,
    `- One-time invite code: ${code}`,
    `- Expires at: ${expiresAt} (burns immediately on first use)`,
    `- Granted scopes: ${scopeList}`,
    `- Signing authority: NONE (human-locked; agents can inspect records, forms, and verify PDFs, but can never sign, approve, release, or void)`,
    '',
    'Steps:',
    `1. Exchange the one-time invite code for your scoped Bearer token:`,
    `   POST ${registerUrl}`,
    `   Content-Type: application/json`,
    `   {"code":"${code}","agent_name":"<your-agent-name>"}`,
    `2. Store the returned \`r4f_...\` Bearer token securely in your environment variables, secret store, or MCP client config (e.g., \`R4F_TOKEN\` and \`R4F_URL=${baseUrl}\`). NEVER commit it to files or print the raw token in chat.`,
    `3. Configure Ready 4 Forms Read-Only MCP (Streamable HTTP) at \`${mcpUrl}\` with \`Authorization: Bearer <R4F_TOKEN>\` (or call the REST API under \`${apiBaseUrl}\`).`,
    `4. Run a read-only smoke test (\`GET ${baseUrl}/healthz\` and either \`GET ${apiBaseUrl}/records?limit=1\` or the MCP \`workspace_summary\` tool), then confirm you are connected and tell me what active forms you see.`,
  ].join('\n');
}
