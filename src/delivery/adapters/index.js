import { deliverDropbox, DROPBOX_ADAPTER_META, validateDropboxConfig, validateDropboxSecretInput } from './dropbox.js';
import { deliverEmail, EMAIL_ADAPTER_META, validateEmailConfig } from './email.js';
import { deliverS3, S3_ADAPTER_META, validateS3Config, validateS3SecretInput } from './s3.js';
import { deliverWebhook, validateWebhookConfig, validateWebhookSecretInput, WEBHOOK_ADAPTER_META } from './webhook.js';

export const ADAPTERS = Object.freeze({
  email: Object.freeze({
    meta: EMAIL_ADAPTER_META,
    validateConfig: validateEmailConfig,
    validateSecret: () => null,
    deliver: deliverEmail,
  }),
  webhook: Object.freeze({
    meta: WEBHOOK_ADAPTER_META,
    validateConfig: validateWebhookConfig,
    validateSecret: validateWebhookSecretInput,
    deliver: deliverWebhook,
  }),
  s3: Object.freeze({
    meta: S3_ADAPTER_META,
    validateConfig: validateS3Config,
    validateSecret: validateS3SecretInput,
    deliver: deliverS3,
  }),
  dropbox: Object.freeze({
    meta: DROPBOX_ADAPTER_META,
    validateConfig: validateDropboxConfig,
    validateSecret: validateDropboxSecretInput,
    deliver: deliverDropbox,
  }),
});

export function getAdapter(name) {
  const key = String(name || '').trim().toLowerCase();
  const adapter = ADAPTERS[key];
  if (!adapter) {
    throw Object.assign(new Error(`Unsupported delivery adapter "${name}"`), { status: 400, expose: true });
  }
  return adapter;
}

export function listAdapterMetadata() {
  return Object.values(ADAPTERS).map((a) => a.meta);
}
