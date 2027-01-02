import { Readable } from 'node:stream';
import type { SwiftCredentials } from '../credentials-vault';
import {
  IStorageAdapter,
  StorageAdapterError,
  StorageAdapterMetadata,
  StorageAuthenticationError,
  StorageInputError,
  StorageInvalidKeyError,
  StorageListingLimitError,
  StorageNotFoundError,
  StorageServiceError,
  StorageSsrfError,
} from './adapter-interface';
import { remotePathProblem } from '../customer-storage-paths';
import { isPrivateOrRestrictedHost } from '../../security/ssrf';
import { ADAPTER_LISTING_CAP_BYTES } from './http-limits';
import {
  CONTROL_OR_LINE_CHAR,
  FORBIDDEN_PATH_CHAR,
  adapterDispatcher,
  assertAdapterUrlSafe,
  assertCredentialsObject,
  assertTlsEndpoint,
  assertValidMaxFiles,
  assertValidUploadSize,
  encodeSafePathSegments,
  guardedRequest,
  isDevAllowlistedEndpoint,
  isRetryableHttpStatus,
  mapAdapterTransportError,
  parseCleanBaseEndpointUrl,
  parseNonNegativeInt,
  parseValidDate,
  readBoundedBody,
  readErrorText,
  readHeaderString,
  readJsonBody,
  releaseDispatcher,
  stripLeadingSlashes,
  stripTrailingSlashes,
} from './http-guard';

const MAX_SWIFT_LIST_PAGES = 20;
const MAX_SWIFT_PAGE_LIMIT = 1000;
const MAX_CONTAINER_NAME_BYTES = 256;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_TOKEN_TTL_MS = 3_600_000;

interface KeystoneEndpoint {
  interface?: unknown;
  url?: unknown;
  region?: unknown;
  region_id?: unknown;
}

interface KeystoneCatalogEntry {
  type?: unknown;
  name?: unknown;
  endpoints?: unknown;
}

interface KeystoneAuthBody {
  token?: {
    expires_at?: unknown;
    catalog?: unknown;
  };
}

interface SwiftSession {
  storageUrl: string;
  authToken: string;
  expiresAt: number;
}

function assertValidSwiftContainerName(container: unknown, provider = 'swift'): asserts container is string {
  if (
    typeof container !== 'string' ||
    !container ||
    Buffer.byteLength(container, 'utf8') > MAX_CONTAINER_NAME_BYTES ||
    !container.isWellFormed() ||
    FORBIDDEN_PATH_CHAR.test(container) ||
    container.includes('/') ||
    container === '.' ||
    container === '..'
  ) {
    throw new StorageInputError('Invalid Swift container name', provider);
  }
}

function assertCleanEndpointSyntax(rawUrl: string, provider: string, label: string): URL {
  const parsed = parseCleanBaseEndpointUrl(rawUrl, provider, `Invalid Swift ${label}`);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new StorageSsrfError(rawUrl, provider);
  }
  if (!isDevAllowlistedEndpoint(parsed)) {
    assertTlsEndpoint(parsed, provider);
    if (isPrivateOrRestrictedHost(parsed.hostname)) {
      throw new StorageSsrfError(rawUrl, provider);
    }
  }
  return parsed;
}

function assertOptionalCleanString(value: unknown, field: string, provider: string): void {
  if (value === undefined) return;
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || CONTROL_OR_LINE_CHAR.test(value)) {
    throw new StorageInputError(`Invalid Swift ${field}: expected non-empty string`, provider);
  }
}

function normalizeSwiftPrefix(prefix: unknown, provider: string): string {
  if (prefix === undefined || prefix === '') return '';
  if (
    typeof prefix !== 'string' ||
    prefix.startsWith('/') ||
    !prefix.isWellFormed() ||
    FORBIDDEN_PATH_CHAR.test(prefix)
  ) {
    throw new StorageInputError('Invalid Swift prefix', provider);
  }
  const clean = stripLeadingSlashes(stripTrailingSlashes(prefix));
  if (!clean) return '';
  const problem = remotePathProblem(clean, { allowEmpty: false });
  if (problem) {
    throw new StorageInputError(`Invalid Swift prefix: ${problem}`, provider);
  }
  return clean;
}

/** Validates Swift credential fields synchronously at registration or adapter creation. */
export function validateSwiftAuthFields(credentials: SwiftCredentials, provider = 'swift'): void {
  assertCredentialsObject(credentials, provider);
  assertValidSwiftContainerName(credentials.container, provider);
  normalizeSwiftPrefix(credentials.prefix, provider);

  const hasTokenAuth = credentials.storageUrl !== undefined || credentials.authToken !== undefined;
  const hasPasswordAuth = credentials.authUrl !== undefined || credentials.username !== undefined || credentials.password !== undefined;

  if (hasTokenAuth && !hasPasswordAuth) {
    if (typeof credentials.storageUrl !== 'string' || !credentials.storageUrl) {
      throw new StorageAuthenticationError('Swift storageUrl is required with authToken', provider);
    }
    assertCleanEndpointSyntax(credentials.storageUrl, provider, 'storageUrl');
    if (typeof credentials.authToken !== 'string' || !credentials.authToken.trim() || CONTROL_OR_LINE_CHAR.test(credentials.authToken)) {
      throw new StorageAuthenticationError('Swift authToken must be a valid non-empty string', provider);
    }
  } else if (hasPasswordAuth) {
    if (typeof credentials.authUrl !== 'string' || !credentials.authUrl) {
      throw new StorageAuthenticationError('Swift authUrl is required for Keystone authentication', provider);
    }
    assertCleanEndpointSyntax(credentials.authUrl, provider, 'authUrl');
    if (typeof credentials.username !== 'string' || !credentials.username.trim() || CONTROL_OR_LINE_CHAR.test(credentials.username)) {
      throw new StorageAuthenticationError('Swift username must be a valid non-empty string', provider);
    }
    if (typeof credentials.password !== 'string' || !credentials.password || credentials.password.includes('\0')) {
      throw new StorageAuthenticationError('Swift password must be a valid non-empty string', provider);
    }
    if (credentials.storageUrl !== undefined) {
      assertCleanEndpointSyntax(credentials.storageUrl, provider, 'storageUrl');
    }
  } else {
    throw new StorageAuthenticationError(
      'Swift credentials require either (storageUrl + authToken) or (authUrl + username + password)',
      provider
    );
  }

  assertOptionalCleanString(credentials.projectName, 'projectName', provider);
  assertOptionalCleanString(credentials.projectId, 'projectId', provider);
  assertOptionalCleanString(credentials.userDomainName, 'userDomainName', provider);
  assertOptionalCleanString(credentials.projectDomainName, 'projectDomainName', provider);
  assertOptionalCleanString(credentials.region, 'region', provider);
}

function encodeSwiftObjectKey(remotePath: string, credPrefix: string, provider: string): string {
  if (typeof remotePath !== 'string' || !remotePath || remotePath.startsWith('/')) {
    throw new StorageInvalidKeyError('Swift object key must be a relative non-empty string without leading "/"', provider);
  }
  const encodedKey = encodeSafePathSegments(remotePath, provider);
  if (!credPrefix) return encodedKey;
  const encodedPrefix = encodeSafePathSegments(credPrefix, provider);
  return `${encodedPrefix}/${encodedKey}`;
}

function selectCatalogStorageUrl(
  catalog: unknown,
  preferredRegion: string | undefined,
  provider: string
): string {
  if (!Array.isArray(catalog)) {
    throw new StorageServiceError('Keystone response is missing a service catalog', provider, { retryable: false });
  }
  const service = (catalog as KeystoneCatalogEntry[]).find(
    (entry) => entry && (entry.type === 'object-store' || entry.name === 'swift')
  );
  if (!service || !Array.isArray(service.endpoints)) {
    throw new StorageServiceError('Keystone catalog does not contain an OpenStack Swift object-store service', provider, {
      retryable: false,
    });
  }

  const endpoints = service.endpoints as KeystoneEndpoint[];
  const publicEndpoints = endpoints.filter((ep) => ep && ep.interface === 'public' && typeof ep.url === 'string');
  const candidates = publicEndpoints.length > 0 ? publicEndpoints : endpoints.filter((ep) => ep && typeof ep.url === 'string');

  let chosen = candidates[0];
  if (preferredRegion) {
    const regionLower = preferredRegion.toLowerCase();
    const matched = candidates.find(
      (ep) =>
        (typeof ep.region === 'string' && ep.region.toLowerCase() === regionLower) ||
        (typeof ep.region_id === 'string' && ep.region_id.toLowerCase() === regionLower)
    );
    if (!matched) {
      throw new StorageServiceError(`Keystone catalog has no Swift endpoint in region "${preferredRegion}"`, provider, {
        retryable: false,
      });
    }
    chosen = matched;
  }

  if (!chosen || typeof chosen.url !== 'string' || !chosen.url) {
    throw new StorageServiceError('Keystone catalog has no usable Swift endpoint URL', provider, { retryable: false });
  }
  const parsed = assertCleanEndpointSyntax(chosen.url, provider, 'catalog storageUrl');
  return stripTrailingSlashes(parsed.href);
}

function parseSwiftListingBody(
  text: string,
  credPrefix: string,
  maxFiles: number,
  files: Array<{ path: string; size: number }>,
  provider: string
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new StorageServiceError(`The ${provider} listing answer is not valid JSON`, provider, { retryable: false }, err);
  }
  if (!Array.isArray(parsed)) {
    throw new StorageServiceError(`The ${provider} listing answer has an invalid JSON shape`, provider, { retryable: false });
  }
  const prefixTrim = credPrefix ? `${credPrefix}/` : '';
  let lastName: string | undefined;
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const rawName = (item as { name?: unknown; subdir?: unknown }).name;
    if (typeof rawName !== 'string' || !rawName) continue;
    lastName = rawName;
    if (rawName.endsWith('/')) continue;
    const stripped = prefixTrim && rawName.startsWith(prefixTrim) ? rawName.slice(prefixTrim.length) : rawName;
    if (!stripped || stripped.startsWith('/') || FORBIDDEN_PATH_CHAR.test(stripped)) continue;
    if (stripped.split('/').some((seg) => !seg || seg === '.' || seg === '..')) continue;
    const size = parseNonNegativeInt((item as { bytes?: unknown }).bytes) ?? 0;
    files.push({ path: stripped, size });
    if (files.length > maxFiles) {
      throw new StorageListingLimitError(maxFiles, provider);
    }
  }
  return parsed.length >= MAX_SWIFT_PAGE_LIMIT ? lastName : undefined;
}

/** OpenStack Swift Object Storage v1 adapter supporting pre-issued tokens and Keystone v3 password authentication. */
export class SwiftStorageAdapter implements IStorageAdapter {
  readonly providerName = 'swift';
  private readonly container: string;
  private readonly credPrefix: string;
  private cachedSession: SwiftSession | null = null;

  constructor(private readonly credentials: SwiftCredentials) {
    validateSwiftAuthFields(credentials, this.providerName);
    this.container = credentials.container;
    this.credPrefix = normalizeSwiftPrefix(credentials.prefix, this.providerName);
    if (credentials.storageUrl && credentials.authToken && !credentials.authUrl) {
      const parsed = assertCleanEndpointSyntax(credentials.storageUrl, this.providerName, 'storageUrl');
      this.cachedSession = {
        storageUrl: stripTrailingSlashes(parsed.href),
        authToken: credentials.authToken,
        expiresAt: Number.POSITIVE_INFINITY,
      };
    }
  }

  private get usesKeystone(): boolean {
    return Boolean(this.credentials.authUrl);
  }

  private buildKeystoneAuthPayload(): Record<string, unknown> {
    const userDomain = this.credentials.userDomainName ?? 'Default';
    const identity = {
      methods: ['password'],
      password: {
        user: {
          name: this.credentials.username,
          domain: { name: userDomain },
          password: this.credentials.password,
        },
      },
    };
    if (this.credentials.projectId) {
      return { auth: { identity, scope: { project: { id: this.credentials.projectId } } } };
    }
    if (this.credentials.projectName) {
      return {
        auth: {
          identity,
          scope: {
            project: {
              name: this.credentials.projectName,
              domain: { name: this.credentials.projectDomainName ?? userDomain },
            },
          },
        },
      };
    }
    return { auth: { identity } };
  }

  private async authenticateKeystone(): Promise<SwiftSession> {
    const rawAuthUrl = stripTrailingSlashes(assertCleanEndpointSyntax(this.credentials.authUrl!, this.providerName, 'authUrl').href);
    const tokenEndpoint = rawAuthUrl.endsWith('/auth/tokens') ? rawAuthUrl : `${rawAuthUrl}/auth/tokens`;
    await assertAdapterUrlSafe(tokenEndpoint, this.providerName);

    const dispatcher = adapterDispatcher(tokenEndpoint);
    let subjectToken: string | undefined;
    let body: KeystoneAuthBody;
    try {
      const res = await guardedRequest(tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(this.buildKeystoneAuthPayload()),
        dispatcher,
      });
      if (res.statusCode === 401 || res.statusCode === 403) {
        await readErrorText(res.body, this.providerName);
        throw new StorageAuthenticationError(`Keystone authentication failed (${res.statusCode})`, this.providerName);
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const errText = await readErrorText(res.body, this.providerName);
        throw new StorageServiceError(`Keystone authentication failed (${res.statusCode}): ${errText}`, this.providerName, {
          statusCode: res.statusCode,
          retryable: isRetryableHttpStatus(res.statusCode),
        });
      }
      subjectToken = readHeaderString(res.headers['x-subject-token']);
      if (!subjectToken || !subjectToken.trim() || CONTROL_OR_LINE_CHAR.test(subjectToken)) {
        throw new StorageAuthenticationError('Keystone response did not return a valid X-Subject-Token', this.providerName);
      }
      body = await readJsonBody<KeystoneAuthBody>(res.body, this.providerName);
    } catch (err) {
      throw mapAdapterTransportError(err, tokenEndpoint, this.providerName, '[SwiftAdapter] Keystone auth');
    } finally {
      await releaseDispatcher(dispatcher);
    }

    const storageUrl = this.credentials.storageUrl
      ? stripTrailingSlashes(assertCleanEndpointSyntax(this.credentials.storageUrl, this.providerName, 'storageUrl').href)
      : selectCatalogStorageUrl(body.token?.catalog, this.credentials.region, this.providerName);

    // SSRF-check the catalog-returned Swift storage endpoint before any token is ever sent there.
    await assertAdapterUrlSafe(storageUrl, this.providerName);

    const parsedExpiry = parseValidDate(body.token?.expires_at);
    const expiresAt = parsedExpiry ? parsedExpiry.getTime() : Date.now() + DEFAULT_TOKEN_TTL_MS;
    this.cachedSession = { storageUrl, authToken: subjectToken, expiresAt };
    return this.cachedSession;
  }

  private async getSession(forceRefresh = false): Promise<SwiftSession> {
    if (!forceRefresh && this.cachedSession && Date.now() < this.cachedSession.expiresAt - TOKEN_REFRESH_MARGIN_MS) {
      return this.cachedSession;
    }
    if (!this.usesKeystone) {
      if (!this.cachedSession) {
        throw new StorageAuthenticationError('Missing Swift pre-issued token session', this.providerName);
      }
      return this.cachedSession;
    }
    return this.authenticateKeystone();
  }

  private objectUrl(storageUrl: string, remotePath: string): string {
    const encodedObject = encodeSwiftObjectKey(remotePath, this.credPrefix, this.providerName);
    return `${storageUrl}/${encodeURIComponent(this.container)}/${encodedObject}`;
  }

  private async withSessionRetry<T>(run: (session: SwiftSession) => Promise<T>): Promise<T> {
    const session = await this.getSession(false);
    try {
      return await run(session);
    } catch (err) {
      if (this.usesKeystone && err instanceof StorageAuthenticationError) {
        const refreshed = await this.getSession(true);
        return await run(refreshed);
      }
      throw err;
    }
  }

  async downloadStream(remotePath: string): Promise<NodeJS.ReadableStream> {
    encodeSwiftObjectKey(remotePath, this.credPrefix, this.providerName);
    return this.withSessionRetry(async (session) => {
      const url = this.objectUrl(session.storageUrl, remotePath);
      await assertAdapterUrlSafe(url, this.providerName);
      const dispatcher = adapterDispatcher(url);
      let streaming = false;
      try {
        const res = await guardedRequest(url, {
          method: 'GET',
          headers: { 'X-Auth-Token': session.authToken },
          dispatcher,
        });
        if (res.statusCode === 404) throw new StorageNotFoundError(remotePath, this.providerName);
        if (res.statusCode === 401 || res.statusCode === 403) {
          throw new StorageAuthenticationError(`HTTP ${res.statusCode}`, this.providerName);
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const errText = await readErrorText(res.body, this.providerName);
          throw new StorageServiceError(`[SwiftAdapter] Download failed (${res.statusCode}): ${errText}`, this.providerName, {
            statusCode: res.statusCode,
            retryable: isRetryableHttpStatus(res.statusCode),
          });
        }
        const bodyStream: NodeJS.ReadableStream = res.body;
        streaming = true;
        const closeDispatcher = () => {
          try {
            void Promise.resolve(dispatcher.close?.()).catch(() => {});
          } catch { /* Best-effort handle/stream/dispatcher close. */ }
        };
        bodyStream.once('close', closeDispatcher);
        bodyStream.once('end', closeDispatcher);
        bodyStream.once('error', closeDispatcher);
        return bodyStream;
      } catch (err) {
        throw mapAdapterTransportError(err, url, this.providerName, '[SwiftAdapter] Download');
      } finally {
        if (!streaming) await releaseDispatcher(dispatcher);
      }
    });
  }

  async uploadStream(
    remotePath: string,
    stream: NodeJS.ReadableStream | ReadableStream<Uint8Array>,
    options?: { contentType?: string; size?: number }
  ): Promise<StorageAdapterMetadata> {
    assertValidUploadSize(options?.size, this.providerName);
    encodeSwiftObjectKey(remotePath, this.credPrefix, this.providerName);
    let nodeStream: Readable;
    if ('getReader' in stream) {
      nodeStream = Readable.fromWeb(stream as import('node:stream/web').ReadableStream);
    } else if (stream instanceof Readable) {
      nodeStream = stream;
    } else {
      nodeStream = Readable.from(stream as AsyncIterable<Uint8Array>);
    }

    const session = await this.getSession(false);
    const url = this.objectUrl(session.storageUrl, remotePath);
    await assertAdapterUrlSafe(url, this.providerName);

    const headers: Record<string, string> = {
      'X-Auth-Token': session.authToken,
      'Content-Type': options?.contentType || 'application/octet-stream',
    };
    if (typeof options?.size === 'number') {
      headers['Content-Length'] = String(options.size);
    }

    const dispatcher = adapterDispatcher(url);
    try {
      const res = await guardedRequest(url, {
        method: 'PUT',
        headers,
        body: nodeStream,
        dispatcher,
      });
      if (res.statusCode === 401 || res.statusCode === 403) {
        await readErrorText(res.body, this.providerName).catch(() => undefined);
        throw new StorageAuthenticationError(`HTTP ${res.statusCode}`, this.providerName);
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const errText = await readErrorText(res.body, this.providerName);
        throw new StorageServiceError(`[SwiftAdapter] Upload failed (${res.statusCode}): ${errText}`, this.providerName, {
          statusCode: res.statusCode,
          retryable: isRetryableHttpStatus(res.statusCode),
        });
      }
      await readErrorText(res.body, this.providerName);
      const lenHeader = readHeaderString(res.headers['content-length']);
      return {
        size: options?.size ?? parseNonNegativeInt(lenHeader) ?? 0,
        etag: readHeaderString(res.headers.etag)?.replace(/^"|"$/g, ''),
        contentType: options?.contentType || readHeaderString(res.headers['content-type']),
        lastModified: parseValidDate(readHeaderString(res.headers['last-modified'])),
      };
    } catch (err) {
      throw mapAdapterTransportError(err, url, this.providerName, '[SwiftAdapter] Upload');
    } finally {
      await releaseDispatcher(dispatcher);
    }
  }

  async head(remotePath: string): Promise<StorageAdapterMetadata | null> {
    encodeSwiftObjectKey(remotePath, this.credPrefix, this.providerName);
    return this.withSessionRetry(async (session) => {
      const url = this.objectUrl(session.storageUrl, remotePath);
      await assertAdapterUrlSafe(url, this.providerName);
      const dispatcher = adapterDispatcher(url);
      try {
        const res = await guardedRequest(url, {
          method: 'HEAD',
          headers: { 'X-Auth-Token': session.authToken },
          dispatcher,
        });
        if (res.statusCode === 404) return null;
        if (res.statusCode === 401 || res.statusCode === 403) {
          throw new StorageAuthenticationError(`HTTP ${res.statusCode}`, this.providerName);
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          throw new StorageServiceError(`[SwiftAdapter] Head failed (${res.statusCode})`, this.providerName, {
            statusCode: res.statusCode,
            retryable: isRetryableHttpStatus(res.statusCode),
          });
        }
        return {
          size: parseNonNegativeInt(readHeaderString(res.headers['content-length'])) ?? 0,
          etag: readHeaderString(res.headers.etag)?.replace(/^"|"$/g, ''),
          contentType: readHeaderString(res.headers['content-type']),
          lastModified: parseValidDate(readHeaderString(res.headers['last-modified'])),
        };
      } catch (err) {
        if (err instanceof StorageAdapterError) throw err;
        throw mapAdapterTransportError(err, url, this.providerName, '[SwiftAdapter] Head');
      } finally {
        await releaseDispatcher(dispatcher);
      }
    });
  }

  async delete(remotePath: string): Promise<boolean> {
    encodeSwiftObjectKey(remotePath, this.credPrefix, this.providerName);
    return this.withSessionRetry(async (session) => {
      const url = this.objectUrl(session.storageUrl, remotePath);
      await assertAdapterUrlSafe(url, this.providerName);
      const dispatcher = adapterDispatcher(url);
      try {
        const res = await guardedRequest(url, {
          method: 'DELETE',
          headers: { 'X-Auth-Token': session.authToken },
          dispatcher,
        });
        if (res.statusCode === 204 || res.statusCode === 200 || res.statusCode === 202) return true;
        if (res.statusCode === 404) return false;
        if (res.statusCode === 401 || res.statusCode === 403) {
          throw new StorageAuthenticationError(`HTTP ${res.statusCode}`, this.providerName);
        }
        if (isRetryableHttpStatus(res.statusCode)) {
          const errText = await readErrorText(res.body, this.providerName);
          throw new StorageServiceError(`[SwiftAdapter] Delete failed (${res.statusCode}): ${errText}`, this.providerName, {
            statusCode: res.statusCode,
            retryable: true,
          });
        }
        return false;
      } catch (err) {
        throw mapAdapterTransportError(err, url, this.providerName, '[SwiftAdapter] Delete');
      } finally {
        await releaseDispatcher(dispatcher);
      }
    });
  }

  async listObjects(prefix: string, maxFiles: number): Promise<Array<{ path: string; size: number }>> {
    assertValidMaxFiles(maxFiles, this.providerName);
    if (typeof prefix !== 'string' || prefix.startsWith('/')) {
      throw new StorageInvalidKeyError('Swift listing prefix must be a relative string without leading "/"', this.providerName);
    }
    const prefixProblem = remotePathProblem(prefix, { allowEmpty: true });
    if (prefixProblem) {
      throw new StorageInvalidKeyError(`prefix ${prefixProblem}`, this.providerName);
    }
    const cleanRel = stripLeadingSlashes(prefix);
    let fullPrefix = cleanRel;
    if (this.credPrefix) {
      fullPrefix = cleanRel ? `${this.credPrefix}/${cleanRel}` : `${this.credPrefix}/`;
    }

    return this.withSessionRetry(async (session) => {
      const files: Array<{ path: string; size: number }> = [];
      let marker: string | undefined;

      for (let page = 0; page < MAX_SWIFT_LIST_PAGES; page++) {
        const query = new URLSearchParams({
          format: 'json',
          limit: String(Math.min(MAX_SWIFT_PAGE_LIMIT, Math.max(1, maxFiles) + 1)),
        });
        if (fullPrefix) query.set('prefix', fullPrefix);
        if (marker) query.set('marker', marker);

        const url = `${session.storageUrl}/${encodeURIComponent(this.container)}?${query.toString()}`;
        await assertAdapterUrlSafe(url, this.providerName);
        const dispatcher = adapterDispatcher(url);
        try {
          const res = await guardedRequest(url, {
            method: 'GET',
            headers: {
              'X-Auth-Token': session.authToken,
              Accept: 'application/json',
            },
            dispatcher,
          });
          if (res.statusCode === 404) throw new StorageNotFoundError(fullPrefix || this.container, this.providerName);
          if (res.statusCode === 401 || res.statusCode === 403) {
            throw new StorageAuthenticationError(`HTTP ${res.statusCode}`, this.providerName);
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const errText = await readErrorText(res.body, this.providerName);
            throw new StorageServiceError(`[SwiftAdapter] List failed (${res.statusCode}): ${errText}`, this.providerName, {
              statusCode: res.statusCode,
              retryable: isRetryableHttpStatus(res.statusCode),
            });
          }

          const { text, truncated } = await readBoundedBody(res.body, this.providerName, ADAPTER_LISTING_CAP_BYTES);
          if (truncated) {
            throw new StorageServiceError(`The ${this.providerName} listing answer is longer than ${ADAPTER_LISTING_CAP_BYTES} bytes`, this.providerName, {
              retryable: false,
            });
          }
          const nextMarker = parseSwiftListingBody(text, this.credPrefix, maxFiles, files, this.providerName);
          if (!nextMarker) return files;
          marker = nextMarker;
        } catch (err) {
          throw mapAdapterTransportError(err, url, this.providerName, '[SwiftAdapter] List');
        } finally {
          await releaseDispatcher(dispatcher);
        }
      }

      throw new StorageServiceError(`The listing did not finish within ${MAX_SWIFT_LIST_PAGES} pages`, this.providerName, { retryable: false });
    });
  }
}
