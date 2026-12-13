/**
 * GitHub-compatible Markdown heading anchor slugs: lower-case text, strip characters outside
 * Unicode Word (`\p{Alphabetic}`, `\p{M}`, `\p{Nd}`, `\p{Pc}`), hyphen (`-`), and space (` `),
 * replace spaces with `-`, and disambiguate duplicate slugs within a document via `-1`, `-2`, ...
 */

const NON_SLUG_CHARS = /[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc} -]/gu;
const ASCII_SPACE = / /g;

/** Computes the base GitHub-style heading slug for `text` without duplicate numbering. */
export function githubSlug(text: string): string {
  return text.toLowerCase().replace(NON_SLUG_CHARS, '').replace(ASCII_SPACE, '-');
}

/** Tracks heading slugs within a single document, numbering collisions (`-1`, `-2`, ...). */
export class HeadingSlugs {
  private readonly counts = new Map<string, number>();

  slug(text: string): string {
    const base = githubSlug(text);
    let candidate = base;
    while (this.counts.has(candidate)) {
      const suffix = (this.counts.get(base) ?? 0) + 1;
      this.counts.set(base, suffix);
      candidate = `${base}-${suffix}`;
    }
    this.counts.set(candidate, 0);
    return candidate;
  }
}
