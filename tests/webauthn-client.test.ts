// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  base64UrlToUint8Array,
  isPasskeyUserCancellation,
  isWebAuthnSupported,
  prepareCreationOptions,
  prepareRequestOptions,
  serializeAuthenticationCredential,
  serializeRegistrationCredential,
  startPasskeyAuthentication,
  startPasskeyRegistration,
  uint8ArrayToBase64Url,
  WebAuthnClientError,
} from '../src/lib/auth/webauthn-client';

function bytesOf(values: number[]): ArrayBuffer {
  const buf = new ArrayBuffer(values.length);
  new Uint8Array(buf).set(values);
  return buf;
}

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'PublicKeyCredential');
});

describe('WebAuthn client base64url encoding and decoding', () => {
  it('encodes known RFC 4648 base64url test vectors without padding', () => {
    expect(uint8ArrayToBase64Url(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe('-__-');
    expect(uint8ArrayToBase64Url(new Uint8Array([0x66, 0x6f, 0x6f]))).toBe('Zm9v');
    expect(uint8ArrayToBase64Url(new Uint8Array([0x66, 0x6f]))).toBe('Zm8');
    expect(uint8ArrayToBase64Url(new Uint8Array([]))).toBe('');
  });

  it('decodes known RFC 4648 base64url test vectors into exact Uint8Array bytes', () => {
    expect([...base64UrlToUint8Array('-__-')]).toEqual([0xfb, 0xff, 0xfe]);
    expect([...base64UrlToUint8Array('Zm9v')]).toEqual([0x66, 0x6f, 0x6f]);
    expect([...base64UrlToUint8Array('Zm8')]).toEqual([0x66, 0x6f]);
  });

  it('rejects empty, malformed, padded, or oversized base64url payloads fail-closed', () => {
    for (const bad of ['', 'a', 'abc+def', 'abc/def', 'Zm8=', 'not valid!', 'A'.repeat(65_537)]) {
      expect(() => base64UrlToUint8Array(bad), `bad=${bad.slice(0, 16)}`).toThrow(WebAuthnClientError);
    }
  });
});

describe('WebAuthn client option preparation and credential serialization', () => {
  it('detects browser PublicKeyCredential support accurately', () => {
    Reflect.deleteProperty(window, 'PublicKeyCredential');
    expect(isWebAuthnSupported()).toBe(false);

    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      value: function PublicKeyCredential() {},
    });
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { create: vi.fn(), get: vi.fn() },
    });
    expect(isWebAuthnSupported()).toBe(true);
  });

  it('prepares registration options with decoded binary buffers and filtered transports', () => {
    const prepared = prepareCreationOptions({
      challenge: 'Zm9v',
      rp: { id: 'convert.example.test', name: 'FileFairy' },
      user: { id: 'dXNyLTE', name: 'qa@example.com', displayName: 'QA User' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      timeout: 300_000,
      attestation: 'none',
      excludeCredentials: [
        { type: 'public-key', id: 'Zm8', transports: ['internal', 'invalid-transport', 'usb'] },
      ],
    });
    expect([...new Uint8Array(prepared.challenge as ArrayBuffer)]).toEqual([0x66, 0x6f, 0x6f]);
    expect([...new Uint8Array(prepared.user.id as ArrayBuffer)]).toEqual([0x75, 0x73, 0x72, 0x2d, 0x31]);
    expect(prepared.excludeCredentials).toHaveLength(1);
    expect(prepared.excludeCredentials?.[0]?.transports).toEqual(['internal', 'usb']);
  });

  it('prepares authentication options and rejects missing challenge fail-closed', () => {
    const prepared = prepareRequestOptions({
      challenge: 'Zm9v',
      rpId: 'convert.example.test',
      allowCredentials: [{ type: 'public-key', id: 'Zm8', transports: ['hybrid'] }],
    });
    expect([...new Uint8Array(prepared.challenge as ArrayBuffer)]).toEqual([0x66, 0x6f, 0x6f]);
    expect(prepared.allowCredentials?.[0]?.transports).toEqual(['hybrid']);

    expect(() => prepareRequestOptions({ challenge: '' })).toThrow(WebAuthnClientError);
  });

  it('serializes attestation and assertion PublicKeyCredential responses into base64url JSON', () => {
    const regCred = {
      id: 'cred-id-1',
      rawId: bytesOf([0x66, 0x6f, 0x6f]),
      type: 'public-key',
      response: {
        clientDataJSON: bytesOf([0x7b, 0x7d]),
        attestationObject: bytesOf([0xa1, 0x01]),
        getTransports: () => ['internal', 'hybrid'],
      },
    } as unknown as Credential;

    expect(serializeRegistrationCredential(regCred)).toEqual({
      id: 'cred-id-1',
      rawId: 'Zm9v',
      type: 'public-key',
      response: {
        clientDataJSON: 'e30',
        attestationObject: 'oQE',
        transports: ['internal', 'hybrid'],
      },
    });

    const authCred = {
      id: 'cred-id-1',
      rawId: bytesOf([0x66, 0x6f, 0x6f]),
      type: 'public-key',
      response: {
        clientDataJSON: bytesOf([0x7b, 0x7d]),
        authenticatorData: bytesOf([0x01, 0x02, 0x03]),
        signature: bytesOf([0x04, 0x05]),
        userHandle: bytesOf([0x75, 0x31]),
      },
    } as unknown as Credential;

    expect(serializeAuthenticationCredential(authCred)).toEqual({
      id: 'cred-id-1',
      rawId: 'Zm9v',
      type: 'public-key',
      response: {
        clientDataJSON: 'e30',
        authenticatorData: 'AQID',
        signature: 'BAU',
        userHandle: 'dTE',
      },
    });

    expect(() => serializeRegistrationCredential(null)).toThrow(WebAuthnClientError);
    expect(() => serializeAuthenticationCredential(null)).toThrow(WebAuthnClientError);
  });

  it('invokes navigator.credentials.create/get and classifies NotAllowedError as user cancellation', async () => {
    const createMock = vi.fn().mockRejectedValueOnce(new DOMException('Cancelled by user', 'NotAllowedError'));
    const getMock = vi.fn().mockResolvedValueOnce({
      id: 'cred-2',
      rawId: bytesOf([0x66, 0x6f]),
      type: 'public-key',
      response: {
        clientDataJSON: bytesOf([0x7b, 0x7d]),
        authenticatorData: bytesOf([0x01]),
        signature: bytesOf([0x02]),
        userHandle: null,
      },
    });
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      value: function PublicKeyCredential() {},
    });
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { create: createMock, get: getMock },
    });

    let caught: unknown;
    try {
      await startPasskeyRegistration({
        challenge: 'Zm9v',
        rp: { name: 'FileFairy' },
        user: { id: 'Zm8', name: 'qa@example.com', displayName: 'QA' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WebAuthnClientError);
    expect(isPasskeyUserCancellation(caught)).toBe(true);

    const authResult = await startPasskeyAuthentication({ challenge: 'Zm9v' });
    expect(authResult.id).toBe('cred-2');
    expect(authResult.response.userHandle).toBeUndefined();
    expect(getMock).toHaveBeenCalledTimes(1);
  });
});
