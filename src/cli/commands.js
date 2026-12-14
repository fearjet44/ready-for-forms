import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildAgentSetupPrompt, normalizePromptUrls, PROMPT_TEMPLATE_VERSION } from '../agent/prompt.js';
import { API_TOKEN_SCOPES, DEFAULT_AGENT_READ_SCOPES } from '../auth/crypto.js';
import { parseArgs, parseNonNegativeInt, parsePositiveInt } from './args.js';
import { createHttpClient, sanitizeFilename } from './client.js';
import { createOsKeyring, normalizeBaseUrl, readConfigFile, resolveCliConfig, writeConfigFile } from './config.js';
import { EXIT_OK, EXIT_RUNTIME, runtimeError, usageError } from './errors.js';

const FORM_ID_RE = /^[a-z0-9-]+$/;
const GLOBAL_VALUE_FLAGS = ['url', 'bot-url', 'config', 'timeout'];
const GLOBAL_BOOL_FLAGS = ['compact', 'help'];
const GLOBAL_ALIASES = { h: 'help' };

function resolveOutputPath(rawOut, fallbackFilename) {
  const out = String(rawOut || '').trim();
  if (!out) {
    throw usageError('Missing required --out <path> destination', 'missing_out');
  }
  const resolved = path.resolve(out);
  if (existsSync(resolved)) {
    const st = statSync(resolved);
    if (st.isDirectory()) {
      const safeName = sanitizeFilename(fallbackFilename) || 'download.pdf';
      return path.join(resolved, safeName);
    }
  }
  return resolved;
}

function writeBinaryFile(targetPath, bytes) {
  try {
    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, bytes);
  } catch (err) {
    throw runtimeError(`Failed to write file "${targetPath}": ${err.message}`, 'file_write_error');
  }
}

function makeClient(cfg, { baseUrl = cfg.url, ctx }) {
  return createHttpClient({
    baseUrl,
    token: cfg.token,
    version: ctx.version,
    timeoutMs: cfg.timeoutMs,
    fetchImpl: ctx.fetchImpl,
  });
}

function resolveBatchMode(flags, cfg) {
  const via = flags.via ? String(flags.via).trim().toLowerCase() : null;
  if (via && via !== 'main' && via !== 'bot') {
    throw usageError(`Invalid --via value "${flags.via}" (expected "main" or "bot")`, 'invalid_argument');
  }
  if (via === 'bot') {
    return { mode: 'bot', baseUrl: cfg.botUrl || cfg.url };
  }
  if (via === 'main') {
    return { mode: 'main', baseUrl: cfg.url };
  }
  if (flags.queue) {
    return { mode: 'bot', baseUrl: cfg.botUrl || cfg.url };
  }
  if (cfg.botUrl && !flags.url) {
    return { mode: 'bot', baseUrl: cfg.botUrl };
  }
  return { mode: 'main', baseUrl: cfg.url };
}

export async function cmdHealth(argv, ctx) {
  const { flags, positionals } = parseArgs(argv, {
    booleanFlags: [...GLOBAL_BOOL_FLAGS],
    valueFlags: [...GLOBAL_VALUE_FLAGS],
    aliases: GLOBAL_ALIASES,
  });
  if (positionals.length) throw usageError(`Unexpected argument: ${positionals[0]}`);
  const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
  const client = makeClient(cfg, { ctx });
  const data = await client.requestJson('GET', '/healthz', { auth: false });
  return { exitCode: data.ok === false ? EXIT_RUNTIME : EXIT_OK, output: data };
}

export async function cmdForms(argv, ctx) {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub === 'list') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS, 'include-inactive'],
      valueFlags: [...GLOBAL_VALUE_FLAGS],
      aliases: GLOBAL_ALIASES,
    });
    if (positionals.length) throw usageError(`Unexpected argument: ${positionals[0]}`);
    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    const client = makeClient(cfg, { ctx });
    const data = await client.requestJson('GET', '/api/forms', {
      query: flags['include-inactive'] ? { includeInactive: '1' } : undefined,
    });
    return { exitCode: EXIT_OK, output: data };
  }

  if (sub === 'get') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS],
      valueFlags: [...GLOBAL_VALUE_FLAGS],
      aliases: GLOBAL_ALIASES,
    });
    if (positionals.length !== 1) throw usageError('Usage: r4f forms get <formId>');
    const formId = positionals[0].trim();
    if (!FORM_ID_RE.test(formId)) {
      throw usageError(`Invalid form ID "${formId}" (expected lowercase alphanumeric slug with hyphens)`, 'invalid_argument');
    }
    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    const client = makeClient(cfg, { ctx });
    const data = await client.requestJson('GET', `/api/forms/${formId}`);
    return { exitCode: EXIT_OK, output: data };
  }

  throw usageError('Usage: r4f forms <list|get>');
}

export async function cmdRecords(argv, ctx) {
  const sub = argv[0];
  const rest = argv.slice(1);

  if (sub === 'list') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS, 'include-data'],
      valueFlags: [
        ...GLOBAL_VALUE_FLAGS,
        'form',
        'tail',
        'status',
        'serial',
        'signer',
        'from',
        'to',
        'field',
        'field-value',
        'q',
        'limit',
        'offset',
      ],
      aliases: { ...GLOBAL_ALIASES, 'form-id': 'form' },
    });
    if (positionals.length) throw usageError(`Unexpected argument: ${positionals[0]}`);
    const query = {
      formId: flags.form,
      tail: flags.tail,
      status: flags.status,
      serial: flags.serial,
      signer: flags.signer,
      from: flags.from,
      to: flags.to,
      field: flags.field,
      fieldValue: flags['field-value'],
      q: flags.q,
      includeData: flags['include-data'] ? '1' : undefined,
      limit: flags.limit !== undefined ? parsePositiveInt(flags.limit, '--limit') : undefined,
      offset: flags.offset !== undefined ? parseNonNegativeInt(flags.offset, '--offset') : undefined,
    };
    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    const client = makeClient(cfg, { ctx });
    const data = await client.requestJson('GET', '/api/records', { query });
    return { exitCode: EXIT_OK, output: data };
  }

  if (sub === 'get') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS],
      valueFlags: [...GLOBAL_VALUE_FLAGS],
      aliases: GLOBAL_ALIASES,
    });
    if (positionals.length !== 1) throw usageError('Usage: r4f records get <recordId>');
    const id = parsePositiveInt(positionals[0], 'recordId');
    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    const client = makeClient(cfg, { ctx });
    const data = await client.requestJson('GET', `/api/records/${id}`);
    return { exitCode: EXIT_OK, output: data };
  }

  if (sub === 'verify') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS],
      valueFlags: [...GLOBAL_VALUE_FLAGS],
      aliases: GLOBAL_ALIASES,
    });
    if (positionals.length !== 1) throw usageError('Usage: r4f records verify <recordId>');
    const id = parsePositiveInt(positionals[0], 'recordId');
    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    const client = makeClient(cfg, { ctx });
    const report = await client.requestJson('GET', `/api/records/${id}/verify`);
    return { exitCode: report.ok === true ? EXIT_OK : EXIT_RUNTIME, output: report };
  }

  if (sub === 'pdf') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS],
      valueFlags: [...GLOBAL_VALUE_FLAGS, 'out', 'stage'],
      aliases: { ...GLOBAL_ALIASES, o: 'out' },
    });
    if (positionals.length !== 1) throw usageError('Usage: r4f records pdf <recordId> --out <path> [--stage <index>]');
    const id = parsePositiveInt(positionals[0], 'recordId');
    const stageIdx = flags.stage !== undefined ? parseNonNegativeInt(flags.stage, '--stage') : null;
    if (!flags.out) throw usageError('Missing required --out <path> for PDF output', 'missing_out');

    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    const client = makeClient(cfg, { ctx });
    const route = stageIdx !== null ? `/api/records/${id}/stages/${stageIdx}/pdf` : `/api/records/${id}/pdf`;
    const dl = await client.downloadBinary(route);

    if (dl.headerSha256 && dl.headerSha256 !== dl.sha256) {
      throw runtimeError(
        `Downloaded PDF failed SHA-256 verification (expected ${dl.headerSha256}, got ${dl.sha256})`,
        'sha256_mismatch',
      );
    }

    const fallbackName = stageIdx !== null ? `record-${id}-stage-${stageIdx}.pdf` : `record-${id}.pdf`;
    const outPath = resolveOutputPath(flags.out, dl.filename || fallbackName);
    writeBinaryFile(outPath, dl.bytes);

    return {
      exitCode: EXIT_OK,
      output: {
        ok: true,
        recordId: id,
        stageIndex: stageIdx,
        path: outPath,
        filename: dl.filename || path.basename(outPath),
        byteLength: dl.bytes.length,
        sha256: dl.sha256,
        verifiedHeaderSha256: Boolean(dl.headerSha256 && dl.headerSha256 === dl.sha256),
      },
    };
  }

  throw usageError('Usage: r4f records <list|get|pdf|verify>');
}

export async function cmdBatch(argv, ctx) {
  const sub = argv[0];
  const rest = argv.slice(1);

  if (sub === 'status') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS, 'open', 'queue'],
      valueFlags: [...GLOBAL_VALUE_FLAGS, 'via'],
      aliases: GLOBAL_ALIASES,
    });
    if (positionals.length > 1) throw usageError('Usage: r4f batch status [batchId] [--open] [--queue] [--via main|bot]');
    const batchId = positionals.length === 1 ? parsePositiveInt(positionals[0], 'batchId') : null;
    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    const { mode, baseUrl } = resolveBatchMode(flags, cfg);
    const client = makeClient(cfg, { baseUrl, ctx });

    if (mode === 'bot') {
      if (batchId !== null) {
        const data = await client.requestJson('GET', `/api/bot/batches/${batchId}`);
        return { exitCode: EXIT_OK, output: data };
      }
      if (flags.queue) {
        const data = await client.requestJson('GET', '/api/bot/queue');
        return { exitCode: EXIT_OK, output: data };
      }
      const data = await client.requestJson('GET', '/api/bot/status');
      return { exitCode: EXIT_OK, output: data };
    }

    if (batchId !== null) {
      const data = await client.requestJson('GET', `/api/batch/batches/${batchId}`);
      return { exitCode: EXIT_OK, output: data };
    }
    const data = await client.requestJson('GET', '/api/batch/batches');
    if (flags.open && Array.isArray(data.batches)) {
      const OPEN = ['pending', 'signing', 'skipped'];
      return {
        exitCode: EXIT_OK,
        output: {
          ...data,
          batches: data.batches.filter((b) => OPEN.some((k) => (b.counts?.[k] || 0) > 0)),
        },
      };
    }
    return { exitCode: EXIT_OK, output: data };
  }

  if (sub === 'prepare') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS],
      valueFlags: [...GLOBAL_VALUE_FLAGS, 'batch', 'timezone', 'via'],
      aliases: GLOBAL_ALIASES,
    });
    const existingBatchId = flags.batch !== undefined ? parsePositiveInt(flags.batch, '--batch') : null;
    if (existingBatchId !== null && positionals.length === 0) {
      throw usageError('Specify at least one PDF file to upload when using --batch <batchId>');
    }

    // Validate local PDF files before making any network requests.
    const filesToUpload = [];
    for (const rawFile of positionals) {
      const fullPath = path.resolve(rawFile);
      let st;
      try {
        st = statSync(fullPath);
      } catch {
        throw usageError(`File not found: "${rawFile}"`, 'file_not_found');
      }
      if (!st.isFile()) {
        throw usageError(`Path is not a regular file: "${rawFile}"`, 'invalid_file');
      }
      let bytes;
      try {
        bytes = readFileSync(fullPath);
      } catch (err) {
        throw runtimeError(`Failed to read "${rawFile}": ${err.message}`, 'file_read_error');
      }
      filesToUpload.push({
        fullPath,
        filename: path.basename(fullPath),
        bytes,
      });
    }

    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    const { mode, baseUrl } = resolveBatchMode(flags, cfg);
    const client = makeClient(cfg, { baseUrl, ctx });

    let batch = null;
    let batchId = existingBatchId;

    if (batchId === null) {
      if (mode === 'bot') {
        const created = await client.requestJson('POST', '/api/bot/batches', {
          query: flags.timezone ? { timezone: flags.timezone } : undefined,
        });
        batch = created.batch;
        batchId = batch.batchId ?? batch.id;
      } else {
        const created = await client.requestJson('POST', '/api/batch/batches', {
          body: flags.timezone ? { timezone: flags.timezone } : {},
        });
        batch = created.batch;
        batchId = batch.id ?? batch.batchId;
      }
    }

    const uploadPrefix = mode === 'bot' ? `/api/bot/batches/${batchId}/documents` : `/api/batch/batches/${batchId}/documents`;
    const documents = [];
    for (const item of filesToUpload) {
      const uploaded = await client.uploadBinary('POST', uploadPrefix, {
        query: { name: item.filename },
        bytes: item.bytes,
        contentType: 'application/pdf',
      });
      documents.push(uploaded.document ?? uploaded);
    }

    return {
      exitCode: EXIT_OK,
      output: {
        ok: true,
        batchId,
        ...(batch ? { batch } : {}),
        documents,
      },
    };
  }

  if (sub === 'download') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS],
      valueFlags: [...GLOBAL_VALUE_FLAGS, 'out'],
      aliases: { ...GLOBAL_ALIASES, o: 'out' },
    });
    if (positionals.length !== 1) throw usageError('Usage: r4f batch download <documentId> --out <path>');
    const docId = parsePositiveInt(positionals[0], 'documentId');
    if (!flags.out) throw usageError('Missing required --out <path> for signed PDF output', 'missing_out');

    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    const targetUrl = cfg.botUrl || cfg.url;
    const client = makeClient(cfg, { baseUrl: targetUrl, ctx });
    const dl = await client.downloadBinary(`/api/bot/documents/${docId}/signed.pdf`, {
      hint404:
        'Signed batch PDF downloads via Bearer tokens are served on the bot listener (R4F_BOT_URL / --bot-url) and require the batch:download scope.',
    });

    const outPath = resolveOutputPath(flags.out, dl.filename || `batch-document-${docId}-signed.pdf`);
    writeBinaryFile(outPath, dl.bytes);

    return {
      exitCode: EXIT_OK,
      output: {
        ok: true,
        documentId: docId,
        path: outPath,
        filename: dl.filename || path.basename(outPath),
        byteLength: dl.bytes.length,
        sha256: dl.sha256,
      },
    };
  }

  throw usageError('Usage: r4f batch <status|prepare|download>');
}

export async function cmdAudit(argv, ctx) {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub !== 'verify') throw usageError('Usage: r4f audit verify');

  const { flags, positionals } = parseArgs(rest, {
    booleanFlags: [...GLOBAL_BOOL_FLAGS],
    valueFlags: [...GLOBAL_VALUE_FLAGS],
    aliases: GLOBAL_ALIASES,
  });
  if (positionals.length) throw usageError(`Unexpected argument: ${positionals[0]}`);
  const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
  const client = makeClient(cfg, { ctx });
  const report = await client.requestJson('GET', '/api/audit/verify');
  return { exitCode: report.ok === true ? EXIT_OK : EXIT_RUNTIME, output: report };
}

export async function cmdAgentPrompt(argv, ctx) {
  const { flags, positionals } = parseArgs(argv, {
    booleanFlags: [...GLOBAL_BOOL_FLAGS, 'raw'],
    valueFlags: [...GLOBAL_VALUE_FLAGS, 'code', 'label', 'scopes', 'expires-at'],
    aliases: GLOBAL_ALIASES,
  });
  if (positionals.length) throw usageError(`Unexpected argument: ${positionals[0]}`);

  const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
  let scopes = [...DEFAULT_AGENT_READ_SCOPES];
  if (flags.scopes !== undefined) {
    const parsed = String(flags.scopes)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parsed.length) throw usageError('--scopes must contain at least one valid scope', 'invalid_scopes');
    for (const s of parsed) {
      if (!API_TOKEN_SCOPES.includes(s)) {
        throw usageError(`Invalid scope "${s}" (allowed: ${API_TOKEN_SCOPES.join(', ')})`, 'invalid_scopes');
      }
    }
    scopes = [...new Set(parsed)];
  }

  const urls = normalizePromptUrls({ baseUrl: cfg.url || '' });
  const prompt = buildAgentSetupPrompt({
    ...urls,
    code: flags.code || null,
    label: flags.label || 'AI Agent',
    scopes,
    expiresAt: flags['expires-at'] || null,
  });

  if (flags.raw) {
    return { exitCode: EXIT_OK, rawText: `${prompt}\n` };
  }
  return {
    exitCode: EXIT_OK,
    output: {
      ok: true,
      promptVersion: PROMPT_TEMPLATE_VERSION,
      ...urls,
      scopes,
      hasInviteCode: Boolean(flags.code && String(flags.code).trim()),
      prompt,
    },
  };
}

export async function cmdAuth(argv, ctx) {
  const sub = argv[0];
  const rest = argv.slice(1);

  if (sub === 'status') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS],
      valueFlags: [...GLOBAL_VALUE_FLAGS],
      aliases: GLOBAL_ALIASES,
    });
    if (positionals.length) throw usageError(`Unexpected argument: ${positionals[0]}`);
    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    return {
      exitCode: EXIT_OK,
      output: {
        ok: true,
        url: cfg.url,
        botUrl: cfg.botUrl,
        configPath: cfg.configPath,
        configExists: cfg.configExists,
        tokenConfigured: Boolean(cfg.token),
        tokenSource: cfg.tokenSource,
        tokenPrefix: cfg.tokenPrefix,
      },
    };
  }

  if (sub === 'save') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS, 'token-stdin', 'keyring'],
      valueFlags: [...GLOBAL_VALUE_FLAGS],
      aliases: GLOBAL_ALIASES,
    });
    if (positionals.length) throw usageError(`Unexpected argument: ${positionals[0]}`);

    const cfgPath = flags.config ? path.resolve(String(flags.config)) : resolveCliConfig({ flags: {}, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring }).configPath;
    const existing = readConfigFile(cfgPath, { platform: ctx.platform }).data;
    const next = { ...existing };

    if (flags.url !== undefined) next.url = normalizeBaseUrl(flags.url, '--url');
    if (flags['bot-url'] !== undefined) next.botUrl = normalizeBaseUrl(flags['bot-url'], '--bot-url');

    let tokenToSave = null;
    if (flags['token-stdin']) {
      tokenToSave = (await ctx.readStdin()).trim();
      if (!tokenToSave) throw usageError('No token received on stdin', 'missing_token');
    } else if (flags.keyring && ctx.env.R4F_TOKEN && String(ctx.env.R4F_TOKEN).trim()) {
      tokenToSave = String(ctx.env.R4F_TOKEN).trim();
    }

    let savedTo = 'config';
    if (tokenToSave) {
      if (flags.keyring) {
        const kr = ctx.keyring || createOsKeyring({ platform: ctx.platform });
        const account = next.url || existing.keyringAccount || 'default';
        kr.set(account, tokenToSave);
        delete next.token;
        next.tokenStorage = 'keyring';
        next.keyringAccount = account;
        savedTo = 'keyring';
      } else {
        next.token = tokenToSave;
        next.tokenStorage = 'config';
        delete next.keyringAccount;
      }
    }

    writeConfigFile(cfgPath, next, { platform: ctx.platform });
    return {
      exitCode: EXIT_OK,
      output: {
        ok: true,
        configPath: cfgPath,
        url: next.url || null,
        botUrl: next.botUrl || null,
        tokenSaved: Boolean(tokenToSave),
        tokenStorage: tokenToSave ? savedTo : next.tokenStorage || (next.token ? 'config' : 'none'),
        tokenPrefix: tokenToSave ? tokenToSave.slice(0, 12) : next.token ? next.token.slice(0, 12) : null,
      },
    };
  }

  if (sub === 'register') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS, 'keyring', 'save'],
      valueFlags: [...GLOBAL_VALUE_FLAGS, 'code', 'agent-name'],
      aliases: GLOBAL_ALIASES,
    });
    if (positionals.length) throw usageError(`Unexpected argument: ${positionals[0]}`);
    const code = String(flags.code || '').trim();
    if (!code) throw usageError('Missing required --code <r4fi_...> invite code', 'code_required');

    const cfg = resolveCliConfig({ flags, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring });
    const client = makeClient(cfg, { ctx });
    const res = await client.requestJson('POST', '/api/agent/register', {
      auth: false,
      body: {
        code,
        agent_name: flags['agent-name'] || 'r4f CLI',
      },
    });

    const existing = readConfigFile(cfg.configPath, { platform: ctx.platform }).data;
    const next = { ...existing, url: cfg.url };
    let savedTo = 'config';
    if (flags.keyring) {
      const kr = ctx.keyring || createOsKeyring({ platform: ctx.platform });
      const account = cfg.url || 'default';
      kr.set(account, res.token);
      delete next.token;
      next.tokenStorage = 'keyring';
      next.keyringAccount = account;
      savedTo = 'keyring';
    } else {
      next.token = res.token;
      next.tokenStorage = 'config';
      delete next.keyringAccount;
    }
    writeConfigFile(cfg.configPath, next, { platform: ctx.platform });

    return {
      exitCode: EXIT_OK,
      output: {
        ok: true,
        tokenId: res.token_id,
        tokenPrefix: res.token_prefix,
        tokenRedacted: true,
        savedTo,
        configPath: cfg.configPath,
        agentName: res.agent_name,
        scopes: res.scopes,
        expiresAt: res.expires_at,
        workspace: res.workspace,
        capabilities: res.capabilities,
      },
    };
  }

  if (sub === 'clear') {
    const { flags, positionals } = parseArgs(rest, {
      booleanFlags: [...GLOBAL_BOOL_FLAGS, 'keyring'],
      valueFlags: [...GLOBAL_VALUE_FLAGS],
      aliases: GLOBAL_ALIASES,
    });
    if (positionals.length) throw usageError(`Unexpected argument: ${positionals[0]}`);

    const cfgPath = flags.config ? path.resolve(String(flags.config)) : resolveCliConfig({ flags: {}, env: ctx.env, platform: ctx.platform, keyring: ctx.keyring }).configPath;
    const file = readConfigFile(cfgPath, { platform: ctx.platform });
    const next = { ...file.data };
    let clearedKeyring = false;
    if (flags.keyring || next.tokenStorage === 'keyring') {
      const kr = ctx.keyring || createOsKeyring({ platform: ctx.platform });
      clearedKeyring = Boolean(kr.clear(next.keyringAccount || next.url || 'default'));
    }
    const hadConfigToken = Boolean(next.token);
    delete next.token;
    delete next.tokenStorage;
    delete next.keyringAccount;
    if (file.exists) {
      writeConfigFile(cfgPath, next, { platform: ctx.platform });
    }
    return {
      exitCode: EXIT_OK,
      output: {
        ok: true,
        configPath: cfgPath,
        clearedConfigToken: hadConfigToken,
        clearedKeyring,
      },
    };
  }

  throw usageError('Usage: r4f auth <status|save|register|clear>');
}
