import { redactForOutput, redactText, redactUrl } from '../security/redact';
import type { ApiKey, WebhookDlqEntry } from './types';

/** API key as returned by the API: no stored hash and no webhook signing secret. */
export type PublicApiKey = Omit<ApiKey, 'keyHash' | 'webhookSecret'> & {
  hasWebhookSecret: boolean;
  sandbox: boolean;
};

/** Webhook DLQ entry as returned by the API: no webhook signing secret, and no credentials in the target URL, payload or error. */
export type PublicWebhookDlqEntry = Omit<WebhookDlqEntry, 'secret'>;

export function toPublicApiKey(key: ApiKey): PublicApiKey {
  const { keyHash: _keyHash, webhookSecret, sandbox, ...rest } = key;
  return { ...rest, hasWebhookSecret: Boolean(webhookSecret), sandbox: Boolean(sandbox) };
}

export function toPublicDlqEntry(entry: WebhookDlqEntry): PublicWebhookDlqEntry {
  const { secret: _secret, ...rest } = entry;
  return {
    ...rest,
    targetUrl: redactUrl(rest.targetUrl),
    payload: redactForOutput(rest.payload),
    errorMessage: rest.errorMessage === undefined ? undefined : redactText(rest.errorMessage),
  };
}
