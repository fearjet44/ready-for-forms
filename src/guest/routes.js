import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { hashToken } from '../auth/crypto.js';
import { resolveRequestBaseUrl } from '../delivery/routes.js';
import { json, pdf } from '../http.js';

const ID = '(\\d{1,12})';
const TOKEN = '([A-Za-z0-9_-]{1,128})';
const GUEST_HTML_PATH = path.resolve(new URL('../../public/guest.html', import.meta.url).pathname);
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'";

const MAX_GUEST_GET_IP = 60;
const MAX_GUEST_OTP_IP = 15;
const MAX_GUEST_OTP_TOKEN = 5;
const MAX_GUEST_SUBMIT_IP = 20;
const MAX_GUEST_SUBMIT_TOKEN = 10;
const MAX_GUEST_PREVIEW_IP = 20;

/**
 * Operator guest-invite CRUD routes (human session only; admin/pilot/mechanic; Bearer tokens blocked)
 * plus the strictly isolated unauthenticated /guest/:token and /api/guest/:token* endpoints.
 */
export function guestRoutes({
  config,
  repo,
  guestService,
  deliveryService,
  requireAuth,
  limited,
  recentCount,
  send = null,
}) {
  const operatorHuman = (fn) => requireAuth({ roles: ['admin', 'pilot', 'mechanic'], allowToken: false })(fn);
  const needDb = () => {
    if (!repo || !guestService) {
      throw Object.assign(new Error('Guest signing links require a database'), { status: 503, expose: true });
    }
  };

  return [
    // Operator API (human session only, Human-Locked Signing Boundary preserved)
    [
      'GET',
      /^\/api\/guest-invites$/,
      operatorHuman(async ({ auth, url }) => {
        needDb();
        const formId = (url.searchParams.get('formId') || '').trim() || null;
        const [invites, enabledForms] = await Promise.all([
          guestService.listInvites({
            formId,
            actorUserId: auth.user.id,
            actorRole: auth.user.role,
          }),
          guestService.listEnabledForms(),
        ]);
        return json(200, {
          invites,
          enabledForms,
          mailReady: Boolean(send || config.dryRun || config.missing.length === 0),
          dryRun: Boolean(config.dryRun),
        });
      }),
    ],
    [
      'POST',
      /^\/api\/guest-invites$/,
      operatorHuman(async ({ auth, body, req }) => {
        needDb();
        const created = await guestService.createInvite({
          formId: body?.formId,
          prefill: body?.prefill,
          lockedFields: body?.lockedFields,
          serialLine: body?.serialLine,
          recipientName: body?.recipientName,
          recipientEmail: body?.recipientEmail,
          requireEmailCode: body?.requireEmailCode === true,
          sendEmail: body?.sendEmail === true,
          ttlMinutes: body?.ttlMinutes,
          ttlHours: body?.ttlHours,
          baseUrl: resolveRequestBaseUrl(req, config) || 'http://127.0.0.1:3000',
          actorUserId: auth.user.id,
          overrideSend: send,
        });
        return json(201, created);
      }),
    ],
    [
      'DELETE',
      new RegExp(`^/api/guest-invites/${ID}$`),
      operatorHuman(async ({ auth }, [id]) => {
        needDb();
        const invite = await guestService.revokeInvite(Number(id), {
          actorUserId: auth.user.id,
          actorRole: auth.user.role,
        });
        return json(200, { invite });
      }),
    ],

    // Isolated guest signing HTML page (no workspace nav, no session required)
    [
      'GET',
      new RegExp(`^/guest/${TOKEN}/?$`),
      async () => ({
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': CSP,
        },
        body: await readFile(GUEST_HTML_PATH),
      }),
    ],

    // Isolated guest JSON/PDF endpoints (token-scoped, IP + token rate-limited)
    [
      'GET',
      new RegExp(`^/api/guest/${TOKEN}$`),
      async ({ ip }, [rawToken]) => {
        if (!repo || !guestService) return json(503, { error: 'Guest signing links require a database' });
        if (limited(`guestget:${ip}`, MAX_GUEST_GET_IP)) {
          return json(429, { error: 'Too many requests — please wait a few minutes and try again.', code: 'rate_limited' });
        }
        const session = await guestService.getGuestSession(rawToken);
        return json(200, session);
      },
    ],
    [
      'POST',
      new RegExp(`^/api/guest/${TOKEN}/email-code$`),
      async ({ ip }, [rawToken]) => {
        if (!repo || !guestService) return json(503, { error: 'Guest signing links require a database' });
        const tokKey = `guestotp-tok:${hashToken(rawToken).slice(0, 16)}`;
        if (limited(`guestotp:${ip}`, MAX_GUEST_OTP_IP) || limited(tokKey, MAX_GUEST_OTP_TOKEN)) {
          return json(429, { error: 'Too many verification code requests — please wait a few minutes.', code: 'rate_limited' });
        }
        const out = await guestService.sendEmailCode(rawToken, { overrideSend: send });
        return json(200, out);
      },
    ],
    [
      'POST',
      new RegExp(`^/api/guest/${TOKEN}/preview$`),
      async ({ ip, body }, [rawToken]) => {
        if (!repo || !guestService) return json(503, { error: 'Guest signing links require a database' });
        if (limited(`guestprev:${ip}`, MAX_GUEST_PREVIEW_IP)) {
          return json(429, { error: 'Too many preview requests — please wait a few minutes.', code: 'rate_limited' });
        }
        const out = await guestService.previewGuestForm(rawToken, body);
        return pdf(out.pdf, out.filename);
      },
    ],
    [
      'POST',
      new RegExp(`^/api/guest/${TOKEN}/submit$`),
      async ({ ip, body, req }, [rawToken]) => {
        if (!repo || !guestService) return json(503, { error: 'Guest signing links require a database' });
        const ipKey = `guestsub:${ip}`;
        const tokKey = `guestsub-tok:${hashToken(rawToken).slice(0, 16)}`;
        if (recentCount(ipKey) >= MAX_GUEST_SUBMIT_IP || recentCount(tokKey) >= MAX_GUEST_SUBMIT_TOKEN) {
          return json(429, { error: 'Too many submission attempts — please wait a few minutes.', code: 'rate_limited' });
        }
        limited(ipKey, MAX_GUEST_SUBMIT_IP);
        limited(tokKey, MAX_GUEST_SUBMIT_TOKEN);
        const out = await guestService.submitGuestForm({
          rawToken,
          body,
          deliveryService,
          baseUrl: resolveRequestBaseUrl(req, config) || 'http://127.0.0.1:3000',
        });
        return json(200, out);
      },
    ],
  ];
}
