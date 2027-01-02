/**
 * Strict, fail-closed public configuration reader for optional consumer cloud-drive pickers.
 *
 * Unconfigured or malformed values disable the provider so no broken menu entry or dummy key
 * ever reaches the browser UI.
 */

export type CloudPickerProviderId = 'googleDrive' | 'dropbox' | 'onedrive';

export interface CloudPickerConfig {
  readonly googleDrive: { readonly clientId: string; readonly apiKey: string } | null;
  readonly dropbox: { readonly appKey: string } | null;
  readonly onedrive: { readonly clientId: string } | null;
}

export interface CloudPickerEnvSource {
  readonly NEXT_PUBLIC_GOOGLE_PICKER_CLIENT_ID?: string;
  readonly NEXT_PUBLIC_GOOGLE_PICKER_API_KEY?: string;
  readonly NEXT_PUBLIC_DROPBOX_APP_KEY?: string;
  readonly NEXT_PUBLIC_ONEDRIVE_CLIENT_ID?: string;
}

const MAX_PUBLIC_KEY_LENGTH = 256;
/** Public OAuth client IDs and picker API keys never contain whitespace or control characters. */
const SAFE_PUBLIC_KEY_PATTERN = /^[\x21-\x7E]{1,256}$/;

function sanitizePublicKey(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PUBLIC_KEY_LENGTH) return null;
  if (!SAFE_PUBLIC_KEY_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/**
 * Reads optional public consumer cloud-picker keys.
 * Uses direct static property accesses when `env` is omitted so Next.js DefinePlugin
 * statically inlines configured NEXT_PUBLIC_* literals into client bundles.
 */
export function readCloudPickerConfig(env?: CloudPickerEnvSource): CloudPickerConfig {
  const googleClientId = sanitizePublicKey(
    env ? env.NEXT_PUBLIC_GOOGLE_PICKER_CLIENT_ID : process.env.NEXT_PUBLIC_GOOGLE_PICKER_CLIENT_ID
  );
  const googleApiKey = sanitizePublicKey(
    env ? env.NEXT_PUBLIC_GOOGLE_PICKER_API_KEY : process.env.NEXT_PUBLIC_GOOGLE_PICKER_API_KEY
  );
  const dropboxAppKey = sanitizePublicKey(
    env ? env.NEXT_PUBLIC_DROPBOX_APP_KEY : process.env.NEXT_PUBLIC_DROPBOX_APP_KEY
  );
  const oneDriveClientId = sanitizePublicKey(
    env ? env.NEXT_PUBLIC_ONEDRIVE_CLIENT_ID : process.env.NEXT_PUBLIC_ONEDRIVE_CLIENT_ID
  );

  return {
    googleDrive: googleClientId && googleApiKey ? { clientId: googleClientId, apiKey: googleApiKey } : null,
    dropbox: dropboxAppKey ? { appKey: dropboxAppKey } : null,
    onedrive: oneDriveClientId ? { clientId: oneDriveClientId } : null,
  };
}

/** Returns the ordered list of consumer cloud-drive pickers that are completely configured. */
export function getEnabledCloudPickers(config: CloudPickerConfig = readCloudPickerConfig()): CloudPickerProviderId[] {
  const enabled: CloudPickerProviderId[] = [];
  if (config.googleDrive) enabled.push('googleDrive');
  if (config.dropbox) enabled.push('dropbox');
  if (config.onedrive) enabled.push('onedrive');
  return enabled;
}
