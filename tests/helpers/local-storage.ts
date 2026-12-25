import { vi } from 'vitest';

/**
 * Ensures `globalThis.localStorage` exposes a working Web Storage API in jsdom tests.
 * Node 24 uses jsdom's built-in storage directly; Node 25+ defines a `globalThis.localStorage`
 * getter that returns `undefined` without `--localstorage-file`, shadowing jsdom.
 */
export function ensureLocalStorage(): Storage {
  const existing = globalThis.localStorage;
  if (
    existing &&
    typeof existing.getItem === 'function' &&
    typeof existing.setItem === 'function' &&
    typeof existing.removeItem === 'function' &&
    typeof existing.clear === 'function'
  ) {
    return existing;
  }
  const store = new Map<string, string>();
  const memoryStorage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(String(key)) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(String(key));
    },
    setItem: (key: string, value: string) => {
      store.set(String(key), String(value));
    },
  };
  vi.stubGlobal('localStorage', memoryStorage);
  return memoryStorage;
}
