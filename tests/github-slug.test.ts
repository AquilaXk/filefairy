import { describe, expect, it } from 'vitest';
import { HeadingSlugs, githubSlug } from '../src/lib/markdown/github-slug';

describe('GitHub-compatible Markdown heading slugs', () => {
  it.each([
    ['ASCII words and punctuation', 'Hello, World! (v2.0)', 'hello-world-v20'],
    ['preserves hyphens and underscores', 'foo_bar - baz--qux', 'foo_bar---baz--qux'],
    ['keeps accented Latin letters', 'Café Crème & Résumé', 'café-crème--résumé'],
    ['keeps Hangul, CJK, and Cyrillic letters', '한글 제목 / 日本語 / Привет мир', '한글-제목--日本語--привет-мир'],
    ['strips emoji and symbols', '🚀 Launch Notes ✨ (100%)', '-launch-notes--100'],
    ['strips non-decimal number symbols like fractions and circled digits', '¼ cup ① step 2', '-cup--step-2'],
    ['preserves Unicode decimal digits and letter numbers', 'Chapter 42 Ⅳ', 'chapter-42-ⅳ'],
    ['preserves Unicode Other_Alphabetic circled and squared letters', 'a Ⓔ Ⓣ ⓘ ⓨ 🄺 🅙 🅨 🅻 b', 'a-ⓔ-ⓣ-ⓘ-ⓨ-🄺-🅙-🅨-🅻-b'],
    ['preserves combining marks', 'e\u0301clair', 'e\u0301clair'],
    ['empty or punctuation-only heading', '!!!', ''],
  ])('%s', (_label, input, expected) => {
    expect(githubSlug(input)).toBe(expected);
  });

  it('gives an unnumbered slug on repeated calls to githubSlug', () => {
    expect([githubSlug('Overview'), githubSlug('Overview')]).toEqual(['overview', 'overview']);
  });

  it('disambiguates repeated headings in order and avoids collisions with explicit suffixes and Object.prototype keys', () => {
    const slugs = new HeadingSlugs();
    expect(['echo', 'echo', 'echo 1', 'echo-1', 'echo', '__proto__', '__proto__', 'constructor'].map((t) => slugs.slug(t))).toEqual([
      'echo',
      'echo-1',
      'echo-1-1',
      'echo-1-2',
      'echo-2',
      '__proto__',
      '__proto__-1',
      'constructor',
    ]);
  });
});
