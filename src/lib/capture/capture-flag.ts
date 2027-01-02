import { ConfigurationError, readConfigVar } from '../config';

/**
 * Whether this server captures websites: on by default (`CAPTURE_WEBSITE_ENABLED` unset or blank defaults to `true`,
 * docs/policy-decisions.md, entries 270, 436 and 443). When set, `'true'` keeps it enabled while `'false'` or any
 * unrecognized non-boolean value disables it as a fail-closed kill-switch.
 */
export function websiteCaptureEnabled(): boolean {
  try {
    return readConfigVar('CAPTURE_WEBSITE_ENABLED');
  } catch (error) {
    if (error instanceof ConfigurationError) return false;
    throw error;
  }
}
