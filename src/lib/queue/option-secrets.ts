import { MAX_SIGN_SEALED_PLAINTEXT_BYTES, SecretSealError, sealJobSecret, unsealJobSecret } from '../security/job-secret-seal';
import { sealWebhookSecret } from '../security/sealed-webhook-secret';
import { ConversionFailedError, type ConversionJobData, type QueuedCaptureJobPayload } from '../types';

/**
 * The open password of a protected input travels through the queue sealed, never as plaintext.
 *
 * `options.password` is replaced by `options.sealedPassword`, an AES-256-GCM blob bound to the id of the job (see
 * job-secret-seal), before the job record is written; the worker opens it in memory at the point of use. The queue
 * therefore never persists the password, and a blob copied into another job fails authentication instead of opening.
 * The per-input `passwords` of a merge node are sealed the same way into `options.sealedPasswords`. The passwords a
 * PDF is protected with (`protect.userPassword` and `protect.ownerPassword`, or the same two keys directly in the
 * options of a pdf.protect node) are sealed into one blob, `protect.sealedPasswords` or `options.sealedProtectPasswords`.
 * An empty password is not a secret and stays as it is.
 */

const SEALED_PASSWORD_KEY = 'sealedPassword';
const SEALED_PASSWORDS_KEY = 'sealedPasswords';
const SEALED_PROTECT_KEY = 'sealedProtectPasswords';
const SEALED_SIGN_KEY = 'sealedSignCredentials';
const SEALED_CAPTURE_KEY = 'sealedCaptureSecrets';
export const PROTECT_PASSWORD_KEYS = ['userPassword', 'ownerPassword'] as const;
export const SIGN_SECRET_KEYS = ['p12Base64', 'privateKeyPem', 'passphrase'] as const;
export const CAPTURE_SECRET_KEYS = ['cookies', 'headers'] as const;
export const NESTED_PASSWORD_CONTAINERS = [
  'unlock',
  'sign',
  'redact',
  'metadata',
  'watermark',
  'extractPages',
  'deletePages',
  'reorder',
  'split',
  'rotate',
] as const;

type OptionsRecord = Record<string, unknown>;

function isRecord(value: unknown): value is OptionsRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasSecretPassword(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

function sealNestedPassword(holder: OptionsRecord, jobId: string): OptionsRecord {
  if (!hasSecretPassword(holder.password)) return holder;
  const { password, ...rest } = holder;
  return { ...rest, [SEALED_PASSWORD_KEY]: sealJobSecret(password as string, jobId) };
}

function openNestedPassword(holder: OptionsRecord, containerName: string, jobId: string): OptionsRecord {
  const hasSealed = SEALED_PASSWORD_KEY in holder && holder[SEALED_PASSWORD_KEY] !== undefined;
  if (!hasSealed) {
    if (hasSecretPassword(holder.password)) {
      throw new SecretSealError(
        'UNSEALED_SECRET',
        `[JobSecretSeal] Refusing ${containerName} options whose password is not sealed.`
      );
    }
    return holder;
  }
  const sealed = holder[SEALED_PASSWORD_KEY];
  if (typeof sealed !== 'string') {
    throw new SecretSealError('MALFORMED_BLOB', `[JobSecretSeal] Sealed ${containerName} password is malformed.`);
  }
  if ('password' in holder && holder.password !== undefined) {
    throw new SecretSealError(
      'UNSEALED_SECRET',
      `[JobSecretSeal] Refusing ${containerName} options carrying both sealed and plaintext passwords.`
    );
  }
  const { [SEALED_PASSWORD_KEY]: _sealed, ...rest } = holder;
  return { ...rest, password: unsealJobSecret(sealed, jobId) };
}

function sealAllNestedPasswords(record: OptionsRecord, jobId: string): OptionsRecord {
  let next = record;
  for (const container of NESTED_PASSWORD_CONTAINERS) {
    const child = next[container];
    if (!isRecord(child)) continue;
    const sealedChild = sealNestedPassword(child, jobId);
    if (sealedChild !== child) next = { ...next, [container]: sealedChild };
  }
  return next;
}

function openAllNestedPasswords(record: OptionsRecord, jobId: string): OptionsRecord {
  let next = record;
  for (const container of NESTED_PASSWORD_CONTAINERS) {
    const child = next[container];
    if (!isRecord(child)) continue;
    const openedChild = openNestedPassword(child, container, jobId);
    if (openedChild !== child) next = { ...next, [container]: openedChild };
  }
  return next;
}

function sealSignCredentials(holder: OptionsRecord, jobId: string): OptionsRecord {
  if (!SIGN_SECRET_KEYS.some((key) => hasSecretPassword(holder[key]))) return holder;
  const secrets: OptionsRecord = {};
  const rest: OptionsRecord = { ...holder };
  for (const key of SIGN_SECRET_KEYS) {
    if (key in rest) secrets[key] = rest[key];
    delete rest[key];
  }
  return {
    ...rest,
    [SEALED_SIGN_KEY]: sealJobSecret(JSON.stringify(secrets), jobId, {
      maxPlaintextBytes: MAX_SIGN_SEALED_PLAINTEXT_BYTES,
    }),
  };
}

function openSignCredentials(holder: OptionsRecord, jobId: string): OptionsRecord {
  const hasUnsealedPlaintext = SIGN_SECRET_KEYS.some(
    (key) => key in holder && holder[key] !== undefined && holder[key] !== ''
  );
  if (!(SEALED_SIGN_KEY in holder) || holder[SEALED_SIGN_KEY] === undefined) {
    if (hasUnsealedPlaintext) {
      throw new SecretSealError(
        'UNSEALED_SECRET',
        '[JobSecretSeal] Refusing sign options whose credentials are not sealed.'
      );
    }
    return holder;
  }
  const sealed = holder[SEALED_SIGN_KEY];
  if (typeof sealed !== 'string') {
    throw new SecretSealError('MALFORMED_BLOB', '[JobSecretSeal] Sealed sign credentials are malformed.');
  }
  if (SIGN_SECRET_KEYS.some((key) => key in holder && holder[key] !== undefined)) {
    throw new SecretSealError(
      'UNSEALED_SECRET',
      '[JobSecretSeal] Refusing sign options carrying both sealed and plaintext credentials.'
    );
  }
  const parsed: unknown = JSON.parse(
    unsealJobSecret(sealed, jobId, { maxPlaintextBytes: MAX_SIGN_SEALED_PLAINTEXT_BYTES })
  );
  if (!isRecord(parsed) || SIGN_SECRET_KEYS.some((key) => key in parsed && typeof parsed[key] !== 'string')) {
    throw new SecretSealError('MALFORMED_BLOB', '[JobSecretSeal] Sealed sign credentials are malformed.');
  }
  const secrets: OptionsRecord = {};
  for (const key of SIGN_SECRET_KEYS) {
    if (key in parsed) secrets[key] = parsed[key];
  }
  const { [SEALED_SIGN_KEY]: _sealed, ...rest } = holder;
  return { ...rest, ...secrets };
}

/** `holder` with its protect passwords (`userPassword`, `ownerPassword`) moved into one sealed blob under `sealedKey`. */
function sealProtectPasswords(holder: OptionsRecord, sealedKey: string, jobId: string): OptionsRecord {
  if (!PROTECT_PASSWORD_KEYS.some((key) => hasSecretPassword(holder[key]))) return holder;
  const secrets: OptionsRecord = {};
  const rest: OptionsRecord = { ...holder };
  for (const key of PROTECT_PASSWORD_KEYS) {
    if (key in rest) secrets[key] = rest[key];
    delete rest[key];
  }
  return { ...rest, [sealedKey]: sealJobSecret(JSON.stringify(secrets), jobId) };
}

function openProtectPasswords(holder: OptionsRecord, sealedKey: string, jobId: string): OptionsRecord {
  const sealed = holder[sealedKey];
  if (typeof sealed !== 'string') return holder;
  const secrets: unknown = JSON.parse(unsealJobSecret(sealed, jobId));
  if (!isRecord(secrets) || PROTECT_PASSWORD_KEYS.some((key) => key in secrets && typeof secrets[key] !== 'string')) {
    throw new SecretSealError('MALFORMED_BLOB', '[JobSecretSeal] Sealed protect passwords are malformed.');
  }
  const { [sealedKey]: _sealed, ...rest } = holder;
  return { ...rest, ...secrets };
}

function sealCaptureSecrets(holder: OptionsRecord, jobId: string): OptionsRecord {
  const hasSecrets = CAPTURE_SECRET_KEYS.some((key) => {
    const val = holder[key];
    if (Array.isArray(val)) return val.length > 0;
    if (isRecord(val)) return Object.keys(val).length > 0;
    return false;
  });
  if (!hasSecrets) return holder;
  const secrets: OptionsRecord = {};
  const rest: OptionsRecord = { ...holder };
  for (const key of CAPTURE_SECRET_KEYS) {
    if (key in rest && rest[key] !== undefined) secrets[key] = rest[key];
    delete rest[key];
  }
  return {
    ...rest,
    [SEALED_CAPTURE_KEY]: sealJobSecret(JSON.stringify(secrets), jobId, {
      maxPlaintextBytes: MAX_SIGN_SEALED_PLAINTEXT_BYTES,
    }),
  };
}

function openCaptureSecrets(holder: OptionsRecord, jobId: string): OptionsRecord {
  const hasPlaintext = CAPTURE_SECRET_KEYS.some((key) => {
    const val = holder[key];
    if (Array.isArray(val)) return val.length > 0;
    if (isRecord(val)) return Object.keys(val).length > 0;
    return val !== undefined;
  });
  if (!(SEALED_CAPTURE_KEY in holder) || holder[SEALED_CAPTURE_KEY] === undefined) {
    if (hasPlaintext) {
      throw new SecretSealError(
        'UNSEALED_SECRET',
        '[JobSecretSeal] Refusing unsealed capture cookies or headers in queued job data.'
      );
    }
    return holder;
  }
  const sealed = holder[SEALED_CAPTURE_KEY];
  if (typeof sealed !== 'string') {
    throw new SecretSealError('MALFORMED_BLOB', '[JobSecretSeal] Sealed capture secrets are malformed.');
  }
  if (hasPlaintext) {
    throw new SecretSealError(
      'UNSEALED_SECRET',
      '[JobSecretSeal] Refusing capture options carrying both sealed and plaintext secrets.'
    );
  }
  const parsed: unknown = JSON.parse(
    unsealJobSecret(sealed, jobId, { maxPlaintextBytes: MAX_SIGN_SEALED_PLAINTEXT_BYTES })
  );
  if (!isRecord(parsed)) {
    throw new SecretSealError('MALFORMED_BLOB', '[JobSecretSeal] Sealed capture secrets are malformed.');
  }
  const secrets: OptionsRecord = {};
  for (const key of CAPTURE_SECRET_KEYS) {
    if (key in parsed) secrets[key] = parsed[key];
  }
  const { [SEALED_CAPTURE_KEY]: _sealed, ...rest } = holder;
  return { ...rest, ...secrets };
}

/** `options` with plaintext passwords replaced by sealed blobs bound to `jobId`. */
export function sealPasswordOption<T>(options: T, jobId: string): T {
  if (!isRecord(options)) return options;
  let sealed: OptionsRecord = options;
  if (hasSecretPassword(options.password)) {
    const { password, ...rest } = sealed;
    sealed = { ...rest, [SEALED_PASSWORD_KEY]: sealJobSecret(password as string, jobId) };
  }
  if (Array.isArray(options.passwords) && options.passwords.some(hasSecretPassword)) {
    const { passwords, ...rest } = sealed;
    sealed = { ...rest, [SEALED_PASSWORDS_KEY]: sealJobSecret(JSON.stringify(passwords), jobId) };
  }
  if (isRecord(options.protect)) {
    const protect = sealProtectPasswords(options.protect, SEALED_PASSWORDS_KEY, jobId);
    if (protect !== options.protect) sealed = { ...sealed, protect };
  }
  sealed = sealAllNestedPasswords(sealed, jobId);
  sealed = sealProtectPasswords(sealed, SEALED_PROTECT_KEY, jobId);
  if (isRecord(sealed.sign)) {
    const sign = sealSignCredentials(sealed.sign, jobId);
    if (sign !== sealed.sign) sealed = { ...sealed, sign };
  }
  sealed = sealSignCredentials(sealed, jobId);
  if (isRecord(sealed.capture)) {
    const capture = sealCaptureSecrets(sealed.capture, jobId);
    if (capture !== sealed.capture) sealed = { ...sealed, capture };
  }
  return sealed as T;
}

/**
 * `options` with its sealed passwords opened into `password` and `passwords`. Options that carry none are returned
 * as they are, including a plaintext password from a job queued before sealing existed.
 *
 * @throws SecretSealError when a blob is not sealed for `jobId` under a configured key.
 */
export function openPasswordOption<T>(options: T, jobId: string): T {
  if (!isRecord(options)) return options;
  let opened: OptionsRecord = options;
  if (typeof options[SEALED_PASSWORD_KEY] === 'string') {
    const { [SEALED_PASSWORD_KEY]: sealed, ...rest } = opened;
    opened = { ...rest, password: unsealJobSecret(sealed as string, jobId) };
  }
  if (typeof opened[SEALED_PASSWORDS_KEY] === 'string') {
    const { [SEALED_PASSWORDS_KEY]: sealed, ...rest } = opened;
    opened = { ...rest, passwords: parsePasswordList(unsealJobSecret(sealed as string, jobId)) };
  }
  if (isRecord(opened.protect)) {
    opened = { ...opened, protect: openProtectPasswords(opened.protect, SEALED_PASSWORDS_KEY, jobId) };
  }
  opened = openAllNestedPasswords(opened, jobId);
  opened = openProtectPasswords(opened, SEALED_PROTECT_KEY, jobId);
  if (isRecord(opened.sign)) {
    const openedSign = openSignCredentials(opened.sign, jobId);
    if (openedSign !== opened.sign) opened = { ...opened, sign: openedSign };
  }
  opened = openSignCredentials(opened, jobId);
  if (isRecord(opened.capture)) {
    const openedCapture = openCaptureSecrets(opened.capture, jobId);
    if (openedCapture !== opened.capture) opened = { ...opened, capture: openedCapture };
  }
  return opened as T;
}

function parsePasswordList(json: string): Array<string | null> {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed) || parsed.some((entry) => entry !== null && typeof entry !== 'string')) {
    throw new SecretSealError('MALFORMED_BLOB', '[JobSecretSeal] Sealed password list is malformed.');
  }
  return parsed as Array<string | null>;
}

/**
 * The job data with the password of its options (and of each task's options) and its webhook secret sealed for `jobId`; the
 * worker opens the webhook secret with `openWebhookSecret` when it signs the delivery.
 *
 * @throws ConversionFailedError (400) when a password is too long to seal, instead of an untyped 500.
 */
export function sealJobDataSecrets(data: ConversionJobData, jobId: string): ConversionJobData {
  try {
    return sealJobDataSecretsUnchecked(data, jobId);
  } catch (error) {
    if (error instanceof SecretSealError && error.code === 'PLAINTEXT_TOO_LARGE') {
      throw new ConversionFailedError('The passwords or signing credentials of this request are too long to be queued.');
    }
    throw error;
  }
}

function sealCaptureJobPayload(captureJob: QueuedCaptureJobPayload, jobId: string): QueuedCaptureJobPayload {
  const sealedOptions = isRecord(captureJob.options)
    ? (sealCaptureSecrets(captureJob.options as OptionsRecord, jobId) as QueuedCaptureJobPayload['options'])
    : captureJob.options;
  if (typeof captureJob.url !== 'string' || captureJob.url.length === 0) {
    return sealedOptions === captureJob.options ? captureJob : { ...captureJob, options: sealedOptions };
  }
  const { url, ...rest } = captureJob;
  return {
    ...rest,
    ...(sealedOptions !== undefined ? { options: sealedOptions } : {}),
    sealedUrl: sealJobSecret(JSON.stringify({ url }), jobId),
  };
}

/** Opens any sealed `cookies`/`headers` inside a queued capture job's options. */
export function openCaptureJobOptions(
  options: QueuedCaptureJobPayload['options'],
  jobId: string
): QueuedCaptureJobPayload['options'] {
  if (!isRecord(options)) return options;
  return openCaptureSecrets(options as OptionsRecord, jobId) as QueuedCaptureJobPayload['options'];
}

/**
 * Opens the sealed URL of a queued capture job inside the worker, failing closed on any unsealed or malformed payload.
 */
export function openCaptureJobUrl(captureJob: QueuedCaptureJobPayload, jobId: string): string {
  if (captureJob.url !== undefined) {
    throw new SecretSealError('UNSEALED_SECRET', '[JobSecretSeal] Refusing a capture job whose url is not sealed.');
  }
  if (typeof captureJob.sealedUrl !== 'string') {
    throw new SecretSealError('MALFORMED_BLOB', '[JobSecretSeal] Sealed capture URL is missing.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(unsealJobSecret(captureJob.sealedUrl, jobId));
  } catch (err) {
    throw err instanceof SecretSealError
      ? err
      : new SecretSealError('MALFORMED_BLOB', '[JobSecretSeal] Sealed capture URL is malformed.');
  }
  const url = isRecord(parsed) ? parsed.url : undefined;
  if (typeof url !== 'string' || url.length === 0) {
    throw new SecretSealError('MALFORMED_BLOB', '[JobSecretSeal] Sealed capture URL is malformed.');
  }
  return url;
}

function sealJobDataSecretsUnchecked(data: ConversionJobData, jobId: string): ConversionJobData {
  const tasks = data.tasks?.map((task) => ({ ...task, options: sealPasswordOption(task.options, jobId) }));
  const toolJob = data.toolJob
    ? { ...data.toolJob, options: sealPasswordOption(data.toolJob.options, jobId) }
    : undefined;
  const archiveInspect = data.archiveInspect?.options
    ? { ...data.archiveInspect, options: sealPasswordOption(data.archiveInspect.options, jobId) }
    : data.archiveInspect;
  const captureJob = data.captureJob ? sealCaptureJobPayload(data.captureJob, jobId) : undefined;
  return {
    ...data,
    options: sealPasswordOption(data.options, jobId),
    ...(tasks === undefined ? {} : { tasks }),
    ...(toolJob === undefined ? {} : { toolJob }),
    ...(archiveInspect === undefined ? {} : { archiveInspect }),
    ...(captureJob === undefined ? {} : { captureJob }),
    ...(data.webhookSecret ? { webhookSecret: sealWebhookSecret(data.webhookSecret, jobId) } : {}),
  };
}
