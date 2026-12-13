export interface LocaleCookieConfig {
  readonly name: string;
  readonly sameSite?: 'lax' | 'strict' | 'none';
}

export interface RoutingConfig<Locales extends readonly string[] = readonly string[]> {
  readonly locales: Locales;
  readonly defaultLocale: Locales[number];
  readonly localePrefix?: 'as-needed' | 'always' | 'never';
  readonly localeCookie?: false | LocaleCookieConfig;
  readonly localeDetection?: boolean;
  readonly alternateLinks?: boolean;
}

export function defineRouting<const Locales extends readonly string[]>(
  config: RoutingConfig<Locales>
): RoutingConfig<Locales> {
  return config;
}
