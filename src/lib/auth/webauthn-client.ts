/**
 * Browser-side W3C WebAuthn ceremony helper (zero external dependencies).
 *
 * Converts base64url fields between JSON wire payloads and `ArrayBuffer` inputs for
 * `navigator.credentials.create` / `navigator.credentials.get`, failing closed on
 * malformed or oversized base64url inputs.
 */

const MAX_BASE64URL_INPUT_CHARS = 65_536;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const VALID_TRANSPORTS: ReadonlySet<AuthenticatorTransport> = new Set([
  'ble',
  'hybrid',
  'internal',
  'nfc',
  'usb',
]);

export type WebAuthnClientErrorCode = 'unsupported' | 'cancelled' | 'invalid_options' | 'invalid_credential';

export class WebAuthnClientError extends Error {
  readonly code: WebAuthnClientErrorCode;

  constructor(code: WebAuthnClientErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WebAuthnClientError';
    this.code = code;
  }
}

export interface PasskeyCredentialDescriptorJson {
  readonly type: 'public-key';
  readonly id: string;
  readonly transports?: readonly string[];
}

export interface PasskeyRegistrationOptionsJson {
  readonly challenge: string;
  readonly rp: { readonly id?: string; readonly name: string };
  readonly user: { readonly id: string; readonly name: string; readonly displayName: string };
  readonly pubKeyCredParams: ReadonlyArray<{ readonly type: 'public-key'; readonly alg: number }>;
  readonly timeout?: number;
  readonly attestation?: AttestationConveyancePreference;
  readonly excludeCredentials?: readonly PasskeyCredentialDescriptorJson[];
  readonly authenticatorSelection?: AuthenticatorSelectionCriteria;
}

export interface PasskeyAuthenticationOptionsJson {
  readonly challenge: string;
  readonly rpId?: string;
  readonly timeout?: number;
  readonly userVerification?: UserVerificationRequirement;
  readonly allowCredentials?: readonly PasskeyCredentialDescriptorJson[];
}

export interface SerializedRegistrationCredential {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly response: {
    readonly clientDataJSON: string;
    readonly attestationObject: string;
    readonly transports?: string[];
  };
}

export interface SerializedAuthenticationCredential {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
    readonly userHandle?: string;
  };
}

/** Returns true when the current browser runtime exposes WebAuthn `PublicKeyCredential` and `navigator.credentials`. */
export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.credentials?.create === 'function' &&
    typeof navigator.credentials?.get === 'function'
  );
}

/** Checks whether an error from `navigator.credentials` represents a user cancellation or timeout. */
export function isPasskeyUserCancellation(error: unknown): boolean {
  if (error instanceof WebAuthnClientError) return error.code === 'cancelled';
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    return error.name === 'NotAllowedError' || error.name === 'AbortError';
  }
  if (error instanceof Error) {
    return error.name === 'NotAllowedError' || error.name === 'AbortError';
  }
  return false;
}

/** Encodes raw bytes into unpadded RFC 4648 base64url text. */
export function uint8ArrayToBase64Url(input: ArrayBuffer | Uint8Array): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const byte = bytes[i];
    if (byte !== undefined) binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** Decodes an RFC 4648 base64url string into bytes, rejecting invalid characters or oversized payloads fail-closed. */
export function base64UrlToUint8Array(encoded: string): Uint8Array<ArrayBuffer> {
  if (
    typeof encoded !== 'string' ||
    encoded.length === 0 ||
    encoded.length > MAX_BASE64URL_INPUT_CHARS ||
    encoded.length % 4 === 1 ||
    !BASE64URL_PATTERN.test(encoded)
  ) {
    throw new WebAuthnClientError('invalid_options', 'Invalid base64url payload.');
  }
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch (error) {
    throw new WebAuthnClientError('invalid_options', 'Malformed base64url encoding.', { cause: error });
  }
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toCredentialDescriptors(
  descriptors: readonly PasskeyCredentialDescriptorJson[] | undefined
): PublicKeyCredentialDescriptor[] | undefined {
  if (!descriptors) return undefined;
  return descriptors.map((item) => {
    const transports = item.transports?.filter((transport): transport is AuthenticatorTransport =>
      VALID_TRANSPORTS.has(transport as AuthenticatorTransport)
    );
    return {
      type: 'public-key',
      id: base64UrlToUint8Array(item.id),
      ...(transports && transports.length > 0 ? { transports } : {}),
    };
  });
}

/** Converts JSON registration options from `/api/auth/passkeys/register/options` into `PublicKeyCredentialCreationOptions`. */
export function prepareCreationOptions(
  options: PasskeyRegistrationOptionsJson
): PublicKeyCredentialCreationOptions {
  if (!options || !options.challenge || !options.user?.id || !options.rp?.name || !Array.isArray(options.pubKeyCredParams)) {
    throw new WebAuthnClientError('invalid_options', 'Passkey registration options are incomplete.');
  }
  return {
    challenge: base64UrlToUint8Array(options.challenge),
    rp: {
      ...(options.rp.id ? { id: options.rp.id } : {}),
      name: options.rp.name,
    },
    user: {
      id: base64UrlToUint8Array(options.user.id),
      name: options.user.name,
      displayName: options.user.displayName,
    },
    pubKeyCredParams: options.pubKeyCredParams.map((param) => ({ type: 'public-key', alg: param.alg })),
    ...(typeof options.timeout === 'number' ? { timeout: options.timeout } : {}),
    ...(options.attestation ? { attestation: options.attestation } : {}),
    ...(options.excludeCredentials ? { excludeCredentials: toCredentialDescriptors(options.excludeCredentials) } : {}),
    ...(options.authenticatorSelection ? { authenticatorSelection: options.authenticatorSelection } : {}),
  };
}

/** Converts JSON assertion options from `/api/auth/passkeys/login/options` into `PublicKeyCredentialRequestOptions`. */
export function prepareRequestOptions(
  options: PasskeyAuthenticationOptionsJson
): PublicKeyCredentialRequestOptions {
  if (!options || !options.challenge) {
    throw new WebAuthnClientError('invalid_options', 'Passkey sign-in options are incomplete.');
  }
  return {
    challenge: base64UrlToUint8Array(options.challenge),
    ...(options.rpId ? { rpId: options.rpId } : {}),
    ...(typeof options.timeout === 'number' ? { timeout: options.timeout } : {}),
    ...(options.userVerification ? { userVerification: options.userVerification } : {}),
    ...(options.allowCredentials ? { allowCredentials: toCredentialDescriptors(options.allowCredentials) } : {}),
  };
}

/** Serializes a browser `PublicKeyCredential` from `navigator.credentials.create` into the JSON format expected by verify. */
export function serializeRegistrationCredential(credential: Credential | null): SerializedRegistrationCredential {
  if (!credential || credential.type !== 'public-key') {
    throw new WebAuthnClientError('invalid_credential', 'Authenticator did not return a public-key credential.');
  }
  const pubKey = credential as PublicKeyCredential;
  const response = pubKey.response as AuthenticatorAttestationResponse | null | undefined;
  if (!response || !response.clientDataJSON || !response.attestationObject) {
    throw new WebAuthnClientError('invalid_credential', 'Authenticator returned an incomplete attestation response.');
  }
  const rawId = uint8ArrayToBase64Url(pubKey.rawId);
  const transports =
    typeof response.getTransports === 'function'
      ? response.getTransports().filter((item): item is string => typeof item === 'string' && item.length > 0)
      : undefined;

  return {
    id: pubKey.id || rawId,
    rawId,
    type: 'public-key',
    response: {
      clientDataJSON: uint8ArrayToBase64Url(response.clientDataJSON),
      attestationObject: uint8ArrayToBase64Url(response.attestationObject),
      ...(transports && transports.length > 0 ? { transports } : {}),
    },
  };
}

/** Serializes a browser `PublicKeyCredential` from `navigator.credentials.get` into the JSON format expected by verify. */
export function serializeAuthenticationCredential(credential: Credential | null): SerializedAuthenticationCredential {
  if (!credential || credential.type !== 'public-key') {
    throw new WebAuthnClientError('invalid_credential', 'Authenticator did not return a public-key credential.');
  }
  const pubKey = credential as PublicKeyCredential;
  const response = pubKey.response as AuthenticatorAssertionResponse | null | undefined;
  if (!response || !response.clientDataJSON || !response.authenticatorData || !response.signature) {
    throw new WebAuthnClientError('invalid_credential', 'Authenticator returned an incomplete assertion response.');
  }
  const rawId = uint8ArrayToBase64Url(pubKey.rawId);
  const userHandle =
    response.userHandle && response.userHandle.byteLength > 0
      ? uint8ArrayToBase64Url(response.userHandle)
      : undefined;

  return {
    id: pubKey.id || rawId,
    rawId,
    type: 'public-key',
    response: {
      clientDataJSON: uint8ArrayToBase64Url(response.clientDataJSON),
      authenticatorData: uint8ArrayToBase64Url(response.authenticatorData),
      signature: uint8ArrayToBase64Url(response.signature),
      ...(userHandle ? { userHandle } : {}),
    },
  };
}

/** Runs a browser WebAuthn registration ceremony and returns the serialized JSON payload for `/api/auth/passkeys/register/verify`. */
export async function startPasskeyRegistration(
  options: PasskeyRegistrationOptionsJson
): Promise<SerializedRegistrationCredential> {
  if (!isWebAuthnSupported()) {
    throw new WebAuthnClientError('unsupported', 'Passkeys are not supported in this browser.');
  }
  const publicKey = prepareCreationOptions(options);
  try {
    const credential = await navigator.credentials.create({ publicKey });
    return serializeRegistrationCredential(credential);
  } catch (error) {
    if (error instanceof WebAuthnClientError) throw error;
    if (isPasskeyUserCancellation(error)) {
      throw new WebAuthnClientError('cancelled', 'Passkey registration was cancelled.', { cause: error });
    }
    throw new WebAuthnClientError('invalid_credential', 'Passkey registration failed in the browser.', { cause: error });
  }
}

/** Runs a browser WebAuthn authentication ceremony and returns the serialized JSON payload for `/api/auth/passkeys/login/verify`. */
export async function startPasskeyAuthentication(
  options: PasskeyAuthenticationOptionsJson
): Promise<SerializedAuthenticationCredential> {
  if (!isWebAuthnSupported()) {
    throw new WebAuthnClientError('unsupported', 'Passkeys are not supported in this browser.');
  }
  const publicKey = prepareRequestOptions(options);
  try {
    const credential = await navigator.credentials.get({ publicKey });
    return serializeAuthenticationCredential(credential);
  } catch (error) {
    if (error instanceof WebAuthnClientError) throw error;
    if (isPasskeyUserCancellation(error)) {
      throw new WebAuthnClientError('cancelled', 'Passkey sign-in was cancelled.', { cause: error });
    }
    throw new WebAuthnClientError('invalid_credential', 'Passkey sign-in failed in the browser.', { cause: error });
  }
}
