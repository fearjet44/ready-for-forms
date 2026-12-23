import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { hashToken } from '../auth/crypto.js';
import { resolveRequestBaseUrl } from '../delivery/routes.js';
import { json, pdf } from '../http.js';

const TOKEN = '([A-Za-z0-9_-]{1,128})';
const HTML_PATH = path.resolve(new URL('../../public/guest-batch.html', import.meta.url).pathname);
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self'";

const MAX_GET_IP = 60;
const MAX_OTP_IP = 15;
const MAX_OTP_TOKEN = 5;
const MAX_SUBMIT_IP = 20;
const MAX_SUBMIT_TOKEN = 10;

/** Isolated one-time guest links for uploaded PDF co-signers. No workspace session. */
export function batchGuestRoutes({ config, repo, service, limited, recentCount }) {
  return [
    [
      'GET',
      new RegExp(`^/guest-batch/${TOKEN}/?$`),
      async () => ({
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': CSP,
        },
        body: await readFile(HTML_PATH),
      }),
    ],
    [
      'GET',
      new RegExp(`^/api/guest-batch/${TOKEN}$`),
      async ({ ip }, [rawToken]) => {
        if (!repo || !service) return json(503, { error: 'Guest signing links require a database' });
        if (limited(`gbatchget:${ip}`, MAX_GET_IP)) {
          return json(429, { error: 'Too many requests — please wait a few minutes and try again.', code: 'rate_limited' });
        }
        return json(200, await service.getBatchGuestSession(rawToken));
      },
    ],
    [
      'GET',
      new RegExp(`^/api/guest-batch/${TOKEN}/document\\.pdf$`),
      async ({ ip }, [rawToken]) => {
        if (!repo || !service) return json(503, { error: 'Guest signing links require a database' });
        if (limited(`gbatchpdf:${ip}`, MAX_GET_IP)) {
          return json(429, { error: 'Too many requests — please wait a few minutes and try again.', code: 'rate_limited' });
        }
        const out = await service.batchGuestPdf(rawToken);
        return pdf(out.pdf, out.filename);
      },
    ],
    [
      'POST',
      new RegExp(`^/api/guest-batch/${TOKEN}/email-code$`),
      async ({ ip }, [rawToken]) => {
        if (!repo || !service) return json(503, { error: 'Guest signing links require a database' });
        const tokKey = `gbatchotp-tok:${hashToken(rawToken).slice(0, 16)}`;
        if (limited(`gbatchotp:${ip}`, MAX_OTP_IP) || limited(tokKey, MAX_OTP_TOKEN)) {
          return json(429, { error: 'Too many verification code requests — please wait a few minutes.', code: 'rate_limited' });
        }
        return json(200, await service.sendBatchGuestEmailCode(rawToken));
      },
    ],
    [
      'POST',
      new RegExp(`^/api/guest-batch/${TOKEN}/sign$`),
      async ({ ip, body, req }, [rawToken]) => {
        if (!repo || !service) return json(503, { error: 'Guest signing links require a database' });
        const ipKey = `gbatchsub:${ip}`;
        const tokKey = `gbatchsub-tok:${hashToken(rawToken).slice(0, 16)}`;
        if (recentCount(ipKey) >= MAX_SUBMIT_IP || recentCount(tokKey) >= MAX_SUBMIT_TOKEN) {
          return json(429, { error: 'Too many submission attempts — please wait a few minutes.', code: 'rate_limited' });
        }
        limited(ipKey, MAX_SUBMIT_IP);
        limited(tokKey, MAX_SUBMIT_TOKEN);
        return json(
          200,
          await service.submitBatchGuestSignature({
            rawToken,
            body,
            baseUrl: resolveRequestBaseUrl(req, config) || '',
          }),
        );
      },
    ],
  ];
}
