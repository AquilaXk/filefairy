import { CloudPickerError } from './validation';

const DEFAULT_SCRIPT_TIMEOUT_MS = 15_000;
const loadedScripts = new Map<string, Promise<void>>();

export interface ScriptLoadOptions {
  readonly id?: string;
  readonly attributes?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

/**
 * Lazily injects an external HTTPS script tag on demand (never at page load), deduplicating concurrent
 * loads and cleaning up failed tags so subsequent clicks can retry cleanly.
 */
export function loadExternalScript(src: string, options: ScriptLoadOptions = {}): Promise<void> {
  if (typeof document === 'undefined') {
    return Promise.reject(new CloudPickerError('sdk_load_failed', 'Document is unavailable for script loading.'));
  }

  const cacheKey = `${src}|${options.id ?? ''}`;
  const existing = loadedScripts.get(cacheKey);
  if (existing) return existing;

  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.defer = true;
    if (options.id) script.id = options.id;
    if (options.attributes) {
      for (const [key, value] of Object.entries(options.attributes)) {
        script.setAttribute(key, value);
      }
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
    let settled = false;
    const finish = (error?: CloudPickerError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      script.onload = null;
      script.onerror = null;
      if (error) {
        script.remove();
        loadedScripts.delete(cacheKey);
        reject(error);
      } else {
        resolve();
      }
    };

    const timer = setTimeout(() => {
      finish(new CloudPickerError('sdk_load_failed', `Timed out loading cloud picker script: ${src}`));
    }, timeoutMs);

    script.onload = () => finish();
    script.onerror = () => finish(new CloudPickerError('sdk_load_failed', `Failed to load cloud picker script: ${src}`));

    document.head.appendChild(script);
  });

  loadedScripts.set(cacheKey, promise);
  return promise;
}

/** Clears cached script promises (for unit test isolation). */
export function resetExternalScriptCache(): void {
  loadedScripts.clear();
}
