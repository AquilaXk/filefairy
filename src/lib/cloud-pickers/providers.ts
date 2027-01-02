import { URL_IMPORT_MAX_BYTES } from '../plan-limits';
import { readCloudPickerConfig, type CloudPickerConfig, type CloudPickerProviderId } from './config';
import { loadExternalScript } from './script-loader';
import {
  assertDownloadedSizeWithinLimit,
  CloudPickerError,
  sanitizeCloudPickerFilename,
  sanitizeCloudPickerMimeType,
  validateCloudPickerFileMeta,
  validateCloudPickerUrl,
  validateGoogleDriveFileId,
} from './validation';

const GOOGLE_GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
const GOOGLE_API_SCRIPT_URL = 'https://apis.google.com/js/api.js';
const DROPBOX_CHOOSER_SCRIPT_URL = 'https://www.dropbox.com/static/api/2/dropins.js';
const ONEDRIVE_PICKER_SCRIPT_URL = 'https://js.live.net/v7.2/OneDrive.js';
const GOOGLE_DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

interface GoogleTokenResponse {
  readonly access_token?: string;
  readonly error?: string;
}

interface GooglePickerDoc {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly mimeType?: unknown;
  readonly sizeBytes?: unknown;
}

interface GooglePickerResponse {
  readonly action?: string;
  readonly docs?: readonly GooglePickerDoc[];
}

interface GooglePickerBuilderInstance {
  addView(view: unknown): GooglePickerBuilderInstance;
  setOAuthToken(token: string): GooglePickerBuilderInstance;
  setDeveloperKey(apiKey: string): GooglePickerBuilderInstance;
  setCallback(callback: (data: GooglePickerResponse) => void): GooglePickerBuilderInstance;
  build(): { setVisible(visible: boolean): void };
}

interface GoogleGlobals {
  readonly gapi?: {
    load(name: string, callback: () => void): void;
  };
  readonly google?: {
    readonly accounts?: {
      readonly oauth2?: {
        initTokenClient(config: {
          client_id: string;
          scope: string;
          callback: (response: GoogleTokenResponse) => void;
          error_callback?: (error: { type?: string }) => void;
        }): { requestAccessToken(options?: { prompt?: string }): void };
      };
    };
    readonly picker?: {
      readonly Action: { readonly PICKED: string; readonly CANCEL: string };
      readonly ViewId: { readonly DOCS: unknown };
      readonly PickerBuilder: new () => GooglePickerBuilderInstance;
    };
  };
}

interface DropboxChosenFile {
  readonly link?: unknown;
  readonly name?: unknown;
  readonly bytes?: unknown;
}

interface DropboxGlobals {
  readonly Dropbox?: {
    choose(options: {
      success: (files: readonly DropboxChosenFile[]) => void;
      cancel?: () => void;
      linkType: 'direct';
      multiselect: boolean;
      folderselect?: boolean;
      sizeLimit?: number;
    }): void;
  };
}

interface OneDriveFileItem {
  readonly name?: unknown;
  readonly size?: unknown;
  readonly '@microsoft.graph.downloadUrl'?: unknown;
  readonly file?: { readonly mimeType?: unknown };
}

interface OneDriveGlobals {
  readonly OneDrive?: {
    open(options: {
      clientId: string;
      action: 'download';
      multiSelect: boolean;
      advanced?: { readonly redirectUri?: string };
      success: (response: { readonly value?: readonly OneDriveFileItem[] }) => void;
      cancel?: () => void;
      error?: (error: unknown) => void;
    }): void;
  };
}

export interface CloudPickerRunOptions {
  readonly config?: CloudPickerConfig;
  readonly maxBytes?: number;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

function readGlobal<T>(key: string): T | undefined {
  return Reflect.get(globalThis, key) as T | undefined;
}

function browserGlobals(): GoogleGlobals & DropboxGlobals & OneDriveGlobals {
  return {
    gapi: readGlobal<GoogleGlobals['gapi']>('gapi'),
    google: readGlobal<GoogleGlobals['google']>('google'),
    Dropbox: readGlobal<DropboxGlobals['Dropbox']>('Dropbox'),
    OneDrive: readGlobal<OneDriveGlobals['OneDrive']>('OneDrive'),
  };
}

function decodeHeaderFilename(rawHeader: string): string {
  try {
    return decodeURIComponent(rawHeader);
  } catch {
    return rawHeader;
  }
}

async function importViaSameOriginProxy(
  validatedUrl: string,
  fallbackFilename: string,
  fallbackMimeType: string,
  maxBytes: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<File> {
  const response = await fetchImpl('/api/fetch-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: validatedUrl }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    if (response.status === 413) {
      throw new CloudPickerError('file_too_large', 'Selected cloud file exceeds the import size limit.');
    }
    throw new CloudPickerError('download_failed', `Proxy import failed with status ${response.status}.`);
  }
  const declaredLen = response.headers.get('content-length');
  if (declaredLen !== null && /^\d+$/.test(declaredLen.trim())) {
    assertDownloadedSizeWithinLimit(Number(declaredLen.trim()), maxBytes);
  }
  const blob = await response.blob();
  assertDownloadedSizeWithinLimit(blob.size, maxBytes);
  const rawHeaderName = response.headers.get('X-Filename');
  const filename = sanitizeCloudPickerFilename(
    rawHeaderName ? decodeHeaderFilename(rawHeaderName) : fallbackFilename,
    fallbackFilename
  );
  const mimeType = sanitizeCloudPickerMimeType(blob.type || fallbackMimeType);
  return new File([blob], filename, { type: mimeType });
}

async function requestGoogleAccessToken(clientId: string): Promise<string> {
  const oauth2 = browserGlobals().google?.accounts?.oauth2;
  if (!oauth2) {
    throw new CloudPickerError('sdk_load_failed', 'Google Identity Services did not initialize.');
  }
  return new Promise<string>((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: GOOGLE_DRIVE_READONLY_SCOPE,
      callback: (response) => {
        if (response.error || !response.access_token) {
          reject(
            new CloudPickerError(
              response.error === 'access_denied' ? 'cancelled' : 'download_failed',
              'Google authorization did not return an access token.'
            )
          );
          return;
        }
        resolve(response.access_token);
      },
      error_callback: (err) => {
        const code = err?.type === 'popup_closed' ? 'cancelled' : 'download_failed';
        reject(new CloudPickerError(code, 'Google authorization popup closed or failed.'));
      },
    });
    client.requestAccessToken({ prompt: '' });
  });
}

async function loadGooglePickerModule(): Promise<NonNullable<NonNullable<GoogleGlobals['google']>['picker']>> {
  const globals = browserGlobals();
  if (globals.google?.picker) return globals.google.picker;
  const gapi = globals.gapi;
  if (!gapi) {
    throw new CloudPickerError('sdk_load_failed', 'Google API loader did not initialize.');
  }
  await new Promise<void>((resolve, reject) => {
    gapi.load('picker', () => {
      if (browserGlobals().google?.picker) resolve();
      else reject(new CloudPickerError('sdk_load_failed', 'Google Picker module failed to load.'));
    });
  });
  const picker = browserGlobals().google?.picker;
  if (!picker) throw new CloudPickerError('sdk_load_failed', 'Google Picker module is unavailable.');
  return picker;
}

async function pickFromGoogleDrive(
  creds: { readonly clientId: string; readonly apiKey: string },
  maxBytes: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<File> {
  await Promise.all([
    loadExternalScript(GOOGLE_GIS_SCRIPT_URL, { id: 'filefairy-google-gis' }),
    loadExternalScript(GOOGLE_API_SCRIPT_URL, { id: 'filefairy-google-api' }),
  ]);
  const [pickerApi, accessToken] = await Promise.all([
    loadGooglePickerModule(),
    requestGoogleAccessToken(creds.clientId),
  ]);

  const doc = await new Promise<GooglePickerDoc>((resolve, reject) => {
    const picker = new pickerApi.PickerBuilder()
      .addView(pickerApi.ViewId.DOCS)
      .setOAuthToken(accessToken)
      .setDeveloperKey(creds.apiKey)
      .setCallback((data) => {
        if (data.action === pickerApi.Action.CANCEL) {
          reject(new CloudPickerError('cancelled', 'Google Drive picker was cancelled.'));
          return;
        }
        if (data.action !== pickerApi.Action.PICKED) return;
        const selected = data.docs?.[0];
        if (!selected) {
          reject(new CloudPickerError('cancelled', 'No file was selected from Google Drive.'));
          return;
        }
        resolve(selected);
      })
      .build();
    picker.setVisible(true);
  });

  const fileId = validateGoogleDriveFileId(doc.id);
  const meta = validateCloudPickerFileMeta({
    name: doc.name,
    sizeBytes: doc.sizeBytes,
    mimeType: doc.mimeType,
    maxBytes,
  });

  const downloadUrl = validateCloudPickerUrl(
    'googleDrive',
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
  );
  const response = await fetchImpl(downloadUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw new CloudPickerError('download_failed', `Google Drive download failed with status ${response.status}.`);
  }
  const declaredLen = response.headers.get('content-length');
  if (declaredLen !== null && /^\d+$/.test(declaredLen.trim())) {
    assertDownloadedSizeWithinLimit(Number(declaredLen.trim()), maxBytes);
  }
  const blob = await response.blob();
  assertDownloadedSizeWithinLimit(blob.size, maxBytes);
  const mimeType = sanitizeCloudPickerMimeType(blob.type || meta.mimeType);
  return new File([blob], meta.filename, { type: mimeType });
}

async function pickFromDropbox(
  creds: { readonly appKey: string },
  maxBytes: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<File> {
  await loadExternalScript(DROPBOX_CHOOSER_SCRIPT_URL, {
    id: 'dropboxjs',
    attributes: { 'data-app-key': creds.appKey },
  });
  const dropbox = browserGlobals().Dropbox;
  if (!dropbox || typeof dropbox.choose !== 'function') {
    throw new CloudPickerError('sdk_load_failed', 'Dropbox Chooser did not initialize.');
  }

  const chosen = await new Promise<DropboxChosenFile>((resolve, reject) => {
    dropbox.choose({
      linkType: 'direct',
      multiselect: false,
      folderselect: false,
      sizeLimit: maxBytes,
      success: (files) => {
        const first = files[0];
        if (!first) {
          reject(new CloudPickerError('cancelled', 'No file was selected from Dropbox.'));
          return;
        }
        resolve(first);
      },
      cancel: () => reject(new CloudPickerError('cancelled', 'Dropbox Chooser was cancelled.')),
    });
  });

  const validatedUrl = validateCloudPickerUrl('dropbox', typeof chosen.link === 'string' ? chosen.link : '');
  const meta = validateCloudPickerFileMeta({
    name: chosen.name,
    sizeBytes: chosen.bytes,
    maxBytes,
  });
  return importViaSameOriginProxy(validatedUrl, meta.filename, meta.mimeType, maxBytes, fetchImpl, signal);
}

async function pickFromOneDrive(
  creds: { readonly clientId: string },
  maxBytes: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<File> {
  await loadExternalScript(ONEDRIVE_PICKER_SCRIPT_URL, { id: 'filefairy-onedrive-sdk' });
  const oneDrive = browserGlobals().OneDrive;
  if (!oneDrive || typeof oneDrive.open !== 'function') {
    throw new CloudPickerError('sdk_load_failed', 'OneDrive File Picker did not initialize.');
  }

  const chosen = await new Promise<OneDriveFileItem>((resolve, reject) => {
    oneDrive.open({
      clientId: creds.clientId,
      action: 'download',
      multiSelect: false,
      success: (response) => {
        const first = response?.value?.[0];
        if (!first) {
          reject(new CloudPickerError('cancelled', 'No file was selected from OneDrive.'));
          return;
        }
        resolve(first);
      },
      cancel: () => reject(new CloudPickerError('cancelled', 'OneDrive File Picker was cancelled.')),
      error: (err) => reject(new CloudPickerError('download_failed', 'OneDrive File Picker failed.', { cause: err })),
    });
  });

  const rawUrl = chosen['@microsoft.graph.downloadUrl'];
  const validatedUrl = validateCloudPickerUrl('onedrive', typeof rawUrl === 'string' ? rawUrl : '');
  const meta = validateCloudPickerFileMeta({
    name: chosen.name,
    sizeBytes: chosen.size,
    mimeType: chosen.file?.mimeType,
    maxBytes,
  });
  return importViaSameOriginProxy(validatedUrl, meta.filename, meta.mimeType, maxBytes, fetchImpl, signal);
}

/** Lazily loads the selected consumer cloud-drive SDK, opens its picker, validates the result fail-closed, and returns a `File`. */
export async function pickFileFromCloudProvider(
  provider: CloudPickerProviderId,
  options: CloudPickerRunOptions = {}
): Promise<File> {
  const config = options.config ?? readCloudPickerConfig();
  const maxBytes = options.maxBytes ?? URL_IMPORT_MAX_BYTES;
  const fetchImpl = options.fetchImpl ?? fetch;

  if (provider === 'googleDrive') {
    if (!config.googleDrive) throw new CloudPickerError('not_configured', 'Google Drive picker is not configured.');
    return pickFromGoogleDrive(config.googleDrive, maxBytes, fetchImpl, options.signal);
  }
  if (provider === 'dropbox') {
    if (!config.dropbox) throw new CloudPickerError('not_configured', 'Dropbox Chooser is not configured.');
    return pickFromDropbox(config.dropbox, maxBytes, fetchImpl, options.signal);
  }
  if (!config.onedrive) throw new CloudPickerError('not_configured', 'OneDrive File Picker is not configured.');
  return pickFromOneDrive(config.onedrive, maxBytes, fetchImpl, options.signal);
}
