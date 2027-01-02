import type {
  AzureBlobCredentials,
  CustomerStorageCredentials,
  GcsCredentials,
  HttpCredentials,
  S3Credentials,
  SftpCredentials,
  StorageProviderType,
  SwiftCredentials,
  WebDavCredentials,
} from './credentials-vault';

function optString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  return typeof value === 'string' ? value : undefined;
}

function reqString(raw: Record<string, unknown>, key: string): string {
  return optString(raw, key) ?? '';
}

function optNumber(raw: Record<string, unknown>, key: string): number | undefined {
  const value = raw[key];
  return typeof value === 'number' ? value : undefined;
}

function optBoolean(raw: Record<string, unknown>, key: string): boolean | undefined {
  const value = raw[key];
  return typeof value === 'boolean' ? value : undefined;
}

function optStringMap(raw: Record<string, unknown>, key: string): Record<string, string> | undefined {
  const value = raw[key];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function assignDefined<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) target[key] = value;
}

function buildS3(raw: Record<string, unknown>): S3Credentials {
  const creds: S3Credentials = {
    type: 's3',
    bucket: reqString(raw, 'bucket'),
    accessKeyId: reqString(raw, 'accessKeyId'),
    secretAccessKey: reqString(raw, 'secretAccessKey'),
  };
  assignDefined(creds, 'region', optString(raw, 'region'));
  assignDefined(creds, 'endpoint', optString(raw, 'endpoint'));
  assignDefined(creds, 'sessionToken', optString(raw, 'sessionToken'));
  assignDefined(creds, 'forcePathStyle', optBoolean(raw, 'forcePathStyle'));
  return creds;
}

function buildGcs(raw: Record<string, unknown>): GcsCredentials {
  const creds: GcsCredentials = { type: 'gcs', bucket: reqString(raw, 'bucket') };
  assignDefined(creds, 'projectId', optString(raw, 'projectId'));
  assignDefined(creds, 'clientEmail', optString(raw, 'clientEmail'));
  assignDefined(creds, 'privateKey', optString(raw, 'privateKey'));
  assignDefined(creds, 'serviceAccountKeyJson', optString(raw, 'serviceAccountKeyJson'));
  assignDefined(creds, 'endpoint', optString(raw, 'endpoint'));
  return creds;
}

function buildAzureBlob(raw: Record<string, unknown>): AzureBlobCredentials {
  const creds: AzureBlobCredentials = {
    type: 'azure-blob',
    storageAccount: reqString(raw, 'storageAccount'),
    containerName: reqString(raw, 'containerName'),
  };
  assignDefined(creds, 'accountKey', optString(raw, 'accountKey'));
  assignDefined(creds, 'sasToken', optString(raw, 'sasToken'));
  assignDefined(creds, 'connectionString', optString(raw, 'connectionString'));
  assignDefined(creds, 'customEndpoint', optString(raw, 'customEndpoint'));
  return creds;
}

function buildSftp(raw: Record<string, unknown>): SftpCredentials {
  const creds: SftpCredentials = {
    type: 'sftp',
    host: reqString(raw, 'host'),
    username: reqString(raw, 'username'),
  };
  assignDefined(creds, 'port', optNumber(raw, 'port'));
  assignDefined(creds, 'password', optString(raw, 'password'));
  assignDefined(creds, 'privateKey', optString(raw, 'privateKey'));
  assignDefined(creds, 'passphrase', optString(raw, 'passphrase'));
  assignDefined(creds, 'hostKey', optString(raw, 'hostKey'));
  assignDefined(creds, 'basePath', optString(raw, 'basePath'));
  return creds;
}

function buildWebDav(raw: Record<string, unknown>): WebDavCredentials {
  const creds: WebDavCredentials = { type: 'webdav', url: reqString(raw, 'url') };
  assignDefined(creds, 'username', optString(raw, 'username'));
  assignDefined(creds, 'password', optString(raw, 'password'));
  assignDefined(creds, 'basePath', optString(raw, 'basePath'));
  return creds;
}

function buildSwift(raw: Record<string, unknown>): SwiftCredentials {
  const creds: SwiftCredentials = { type: 'swift', container: reqString(raw, 'container') };
  assignDefined(creds, 'storageUrl', optString(raw, 'storageUrl'));
  assignDefined(creds, 'authToken', optString(raw, 'authToken'));
  assignDefined(creds, 'authUrl', optString(raw, 'authUrl'));
  assignDefined(creds, 'username', optString(raw, 'username'));
  assignDefined(creds, 'password', optString(raw, 'password'));
  assignDefined(creds, 'projectName', optString(raw, 'projectName'));
  assignDefined(creds, 'projectId', optString(raw, 'projectId'));
  assignDefined(creds, 'userDomainName', optString(raw, 'userDomainName'));
  assignDefined(creds, 'projectDomainName', optString(raw, 'projectDomainName'));
  assignDefined(creds, 'region', optString(raw, 'region'));
  assignDefined(creds, 'prefix', optString(raw, 'prefix'));
  return creds;
}

function buildHttp(raw: Record<string, unknown>): HttpCredentials {
  const creds: HttpCredentials = { type: 'http' };
  assignDefined(creds, 'url', optString(raw, 'url'));
  assignDefined(creds, 'headers', optStringMap(raw, 'headers'));
  assignDefined(creds, 'bearerToken', optString(raw, 'bearerToken'));
  return creds;
}

/**
 * Constructs a discriminated `CustomerStorageCredentials` object from an untyped field map for `providerType`.
 * Browser-safe (type-only imports from `credentials-vault`).
 */
export function buildCustomerStorageCredentials(
  providerType: StorageProviderType,
  raw: Record<string, unknown>
): CustomerStorageCredentials {
  switch (providerType) {
    case 's3':
      return buildS3(raw);
    case 'gcs':
      return buildGcs(raw);
    case 'azure-blob':
      return buildAzureBlob(raw);
    case 'sftp':
      return buildSftp(raw);
    case 'webdav':
      return buildWebDav(raw);
    case 'swift':
      return buildSwift(raw);
    case 'http':
      return buildHttp(raw);
  }
}
