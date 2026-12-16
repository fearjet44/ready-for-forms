import { DEFAULT_AGENT_SCOPES } from '../auth/crypto.js';

export const PROMPT_TEMPLATE_VERSION = '2';

export function buildAgentCurlExample({ registerUrl, code }) {
  return `curl -sS -X POST "${registerUrl}" -H "Content-Type: application/json" -d '{"code":"${code}","agent_name":"my-agent"}'`;
}

export function normalizePromptUrls({ baseUrl = '', registerUrl, mcpUrl, apiBaseUrl } = {}) {
  const origin = String(baseUrl || '').trim().replace(/\/+$/, '') || 'https://your-workspace.example.com';
  return {
    baseUrl: origin,
    registerUrl: registerUrl || `${origin}/api/agent/register`,
    mcpUrl: mcpUrl || `${origin}/api/mcp`,
    apiBaseUrl: apiBaseUrl || `${origin}/api`,
  };
}

export function buildAgentSetupPrompt({
  baseUrl,
  registerUrl,
  mcpUrl,
  apiBaseUrl,
  code = null,
  scopes,
  label = 'AI Agent',
  expiresAt = null,
} = {}) {
  const urls = normalizePromptUrls({ baseUrl, registerUrl, mcpUrl, apiBaseUrl });
  const scopeArray = Array.isArray(scopes) && scopes.length ? scopes : [...DEFAULT_AGENT_SCOPES];
  const scopeList = scopeArray.join(', ');
  const canPrepare = scopeArray.includes('batch:prepare');
  const canWriteForms = scopeArray.includes('forms:write');
  const capabilitySummary =
    canPrepare || canWriteForms
      ? 'agents can inspect records, build form drafts, stage and place batches, and preview PDFs, but can never sign, approve, release, or void'
      : 'agents can inspect records, forms, and verify PDFs, but can never sign, approve, release, or void';
  const cleanCode = code ? String(code).trim() : '';

  if (cleanCode) {
    return [
      `Connect to my Ready 4 Forms workspace (${urls.baseUrl}) using this one-time, single-use registration invite:`,
      '',
      `- Invite label: ${label}`,
      `- One-time invite code: ${cleanCode}`,
      ...(expiresAt ? [`- Expires at: ${expiresAt} (burns immediately on first use)`] : ['- Single-use invite (burns immediately on first use)']),
      `- Granted scopes: ${scopeList}`,
      `- Signing authority: NONE (human-locked; ${capabilitySummary})`,
      '',
      'Steps:',
      `1. Exchange the one-time invite code for your scoped Bearer token:`,
      `   POST ${urls.registerUrl}`,
      `   Content-Type: application/json`,
      `   {"code":"${cleanCode}","agent_name":"<your-agent-name>"}`,
      `   (Or via CLI: \`r4f auth register --url ${urls.baseUrl} --code ${cleanCode} --agent-name "<your-agent-name>" --save\`)`,
      `2. Store the returned \`r4f_...\` Bearer token securely in your environment variables, OS keyring, \`0600\` config file, or MCP client config (e.g., \`R4F_TOKEN\` and \`R4F_URL=${urls.baseUrl}\`). NEVER commit it to files or print the raw token in chat.`,
      `3. Connect using Remote MCP (Streamable HTTP) at \`${urls.mcpUrl}\` with \`Authorization: Bearer <R4F_TOKEN>\`, the REST API under \`${urls.apiBaseUrl}\`, or the deterministic \`r4f\` CLI (\`r4f health\`, \`r4f forms list\`, \`r4f records list\`, \`r4f records verify <id>\`, \`r4f batch status\`, \`r4f audit verify\`).`,
      `4. Run a smoke test (\`r4f health\` / \`GET ${urls.baseUrl}/healthz\` and either \`r4f forms list\`, \`GET ${urls.apiBaseUrl}/records?limit=1\`, or the MCP \`workspace_summary\` tool), then confirm you are connected and tell me what active forms you see.`,
    ].join('\n');
  }

  return [
    `Connect to my Ready 4 Forms workspace (${urls.baseUrl}) using your scoped \`r4f_...\` Bearer token (never embed raw tokens in prompts or commit them to git):`,
    '',
    `- Workspace URL: ${urls.baseUrl}`,
    `- Remote MCP (Streamable HTTP): ${urls.mcpUrl}`,
    `- REST API base: ${urls.apiBaseUrl}`,
    `- One-time agent registration endpoint: ${urls.registerUrl}`,
    `- Default non-signing scopes: ${scopeList}`,
    `- Signing authority: NONE (human-locked; ${capabilitySummary})`,
    '',
    'Setup & deterministic commands:',
    `1. Configure \`R4F_URL=${urls.baseUrl}\` and store your scoped \`r4f_...\` token in \`R4F_TOKEN\`, OS keyring, or a \`0600\` config file (obtain a token from an admin via \`/configure/#agent-invites\` or \`r4f auth register --url ${urls.baseUrl} --code <ONE_TIME_CODE> --save\`).`,
    `2. For hosted / non-shell assistants, configure Remote MCP at \`${urls.mcpUrl}\` with header \`Authorization: Bearer <R4F_TOKEN>\`.`,
    `3. For terminal / coding agents and scripts, use the deterministic \`r4f\` CLI:`,
    `   - \`r4f health\``,
    `   - \`r4f forms list\` / \`r4f forms get <formId>\``,
    `   - \`r4f records list [--form <id>] [--tail <tail>] [--limit <n>]\``,
    `   - \`r4f records get <id>\` / \`r4f records pdf <id> --out <path>\` / \`r4f records verify <id>\``,
    `   - \`r4f batch status [batchId]\` / \`r4f batch prepare [file.pdf ...]\` / \`r4f batch download <docId> --out <path>\``,
    `   - \`r4f audit verify\``,
    `4. Run \`r4f health\` and \`r4f forms list\` (or MCP \`workspace_summary\`) to confirm connectivity and report active forms.`,
  ].join('\n');
}
