/**
 * What the fetcher child process and the session that drives it share: the limits, the refusal error, the image types
 * a signature can name. Nothing here touches the network.
 */

export interface ImageFetchLimits {
  /** Largest single image, in bytes. */
  maxImageBytes: number;
  /** Largest sum of all fetched images of one session, in bytes. */
  maxTotalBytes: number;
  /** Most fetches (successful or not) of one session. */
  maxImages: number;
  /** Longest one fetch, redirects included, in milliseconds. */
  perFetchMs: number;
  /** Longest a connection to a host may take to be accepted, in milliseconds; a host that does not answer in time is not tried again. */
  connectMs: number;
  /** Most hosts of a session that may be found unreachable before a host not yet tried is given up without a connection. */
  maxUnreachableHosts: number;
  /** Longest all fetches of a session together, in milliseconds. */
  totalMs: number;
  /** Most redirects followed for one image. */
  maxRedirects: number;
}

const MEBIBYTE = 1024 * 1024;

export const IMAGE_FETCH_LIMITS: Readonly<ImageFetchLimits> = {
  maxImageBytes: 10 * MEBIBYTE,
  maxTotalBytes: 50 * MEBIBYTE,
  maxImages: 100,
  perFetchMs: 10_000,
  connectMs: 2_000,
  maxUnreachableHosts: 3,
  totalMs: 30_000,
  maxRedirects: 3,
};

/** A fetch that was refused or failed; the message is the reason a warning or a 400 reports. */
export class ImageFetchRefusal extends Error {
  /**
   * @param unreachableHost `host:port` when the refusal is that the host could not be reached (it did not accept the connection in
   *   time, refused it, has no route or no address): the session does not try that host again.
   */
  constructor(
    message: string,
    readonly unreachableHost?: string
  ) {
    super(message);
    this.name = 'ImageFetchRefusal';
  }
}

/** `host:port` of an http or https URL (the scheme's default port when it names none), the key under which an unreachable host is remembered. */
export function hostKey(url: URL): string {
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const defaultPort = url.protocol === 'https:' ? 443 : 80;
  return `${host.toLowerCase()}:${url.port === '' ? defaultPort : url.port}`;
}

const INTERNAL_HOST_SUFFIXES = ['localhost', 'local', 'localdomain', 'internal', 'intranet', 'lan', 'home.arpa'] as const;

/**
 * Returns true for empty, single-label, or internal-suffix hostnames after trimming and stripping all trailing dots.
 * Shared by the host-side AF_UNIX SSRF gate lookup and the confined image fetcher child so both fail closed before DNS.
 */
export function isInternalHostName(hostname: string): boolean {
  const trimmed = hostname.trim().toLowerCase();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 0x2e) end--;
  const name = end === trimmed.length ? trimmed : trimmed.slice(0, end);
  if (!name || !name.includes('.')) return true;
  return INTERNAL_HOST_SUFFIXES.some((suffix) => name === suffix || name.endsWith(`.${suffix}`));
}

export type FetchedImageType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface FetchedImage {
  bytes: Buffer;
  /** The type of the signature the bytes start with, never the one the server declared. */
  mime: FetchedImageType;
}

export const SUPPORTED_TYPES_TEXT = 'PNG, JPEG, GIF or WebP';

function startsWith(bytes: Buffer, signature: readonly number[]): boolean {
  return signature.every((value, index) => bytes[index] === value);
}

/** The image type a byte sequence starts as, or null. */
export function sniffImageType(bytes: Buffer): FetchedImageType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  const head = bytes.subarray(0, 6).toString('latin1');
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** Command-line flag carrying the host-side AF_UNIX gate socket path into the network-isolated fetcher child. */
export const IMAGE_GATE_SOCKET_FLAG = '--gate-socket';

/** Test-only rules that can cross the process boundary: fixed name-server answers, extra permitted addresses, and test CA. */
export interface ImageFetchTestRules {
  /** Host name to the addresses a name server would answer; a host that is not listed does not resolve. */
  hosts?: Record<string, string[]>;
  /** Addresses permitted although they are not public. */
  permitAddresses?: string[];
  /** Any port instead of 80 and 443. */
  anyPort?: boolean;
  /** Test-only PEM certificate authority trusted by the child for local HTTPS tunnel tests. */
  ca?: string;
}

/** What the session sends the fetcher child on stdin, one frame per image. */
export interface ImageFetchRequest {
  url: string;
  maxBytes: number;
  tooLargeReason: string;
  timeoutMs: number;
  connectTimeoutMs: number;
  maxRedirects: number;
  testRules?: ImageFetchTestRules;
}

/**
 * Header of one reply of the child; on success the image bytes follow it. The stream between the worker and the child
 * is a sequence of frames, each a 4-byte big-endian length and that many bytes of JSON; a successful reply is that
 * frame followed by `length` bytes of image.
 */
export type ImageFetchReply = { ok: true; mime: FetchedImageType; length: number } | { ok: false; reason: string; unreachableHost?: string };

/** Longest JSON frame either side accepts. */
export const MAX_FRAME_BYTES = 64 * 1024;
export const FRAME_PREFIX_BYTES = 4;

export function jsonFrame(value: ImageFetchRequest | ImageFetchReply): Buffer {
  const json = Buffer.from(JSON.stringify(value), 'utf8');
  const prefix = Buffer.alloc(FRAME_PREFIX_BYTES);
  prefix.writeUInt32BE(json.length);
  return Buffer.concat([prefix, json]);
}
