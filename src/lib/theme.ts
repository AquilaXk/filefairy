/**
 * Browser chrome colours for the theme-color meta tags and the web app manifest. They mirror the --c-canvas tokens in
 * src/app/globals.css: alabaster-lavender in light mode and obsidian-violet in dark mode.
 */
export const THEME_COLORS = {
  light: '#faf9fe',
  dark: '#13121a',
} as const;

/** The two media-qualified theme-color entries the layout renders. */
export const THEME_COLOR_META = [
  { media: '(prefers-color-scheme: light)', color: THEME_COLORS.light },
  { media: '(prefers-color-scheme: dark)', color: THEME_COLORS.dark },
] as const;
