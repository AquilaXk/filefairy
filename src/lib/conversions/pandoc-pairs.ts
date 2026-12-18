import { EngineUnavailableError } from '../types';
import { engineSourceFormat } from '../format-aliases';

/**
 * The pairs that only pandoc converts (docs/policy-decisions.md, "Markdown, plain text and HTML to LaTeX and reStructuredText"): the
 * reference writes them with pandoc 3.14 as its default engine version, and the in-process engine has no writer for either target. The worker
 * runs the pinned release program unmodified in the process sandbox; a worker without it answers with an unavailable engine and never writes
 * a file of its own.
 */
/**
 * Markdown and plain text are read as `markdown` with the `citations` extension off. pandoc (measured on 3.1.11) reads a run of links such as
 * `[a_1*](u), [a_2*](u), ...` in time that grows about fourfold with every two links (a source of 400 bytes outlasts the time limit of the
 * worker), and the extension is where it grows: the reader tries a citation at every bracket. The extension is off for every source, whatever
 * it holds (a check for an `@` first would not hold, since the growth does not need one). A `[@key]` then stays text, as in any reader
 * without citations.
 */
const MARKDOWN_READER = 'markdown-citations';
const PANDOC_READERS: Readonly<Record<string, string>> = { md: MARKDOWN_READER, txt: MARKDOWN_READER, html: 'html' };
const PANDOC_WRITERS: Readonly<Record<string, string>> = { tex: 'latex', rst: 'rst' };
/** The pairs the reference lists: there is no HTML or plain text to reStructuredText pair. */
const PANDOC_PAIRS: ReadonlySet<string> = new Set(['md->rst', 'md->tex', 'html->tex', 'txt->tex']);

/** The name the unavailable-engine error carries, and the key of the program in the worker's binary table. */
export const PANDOC_ENGINE_NAME = 'pandoc';

export function isPandocPair(source: string, target: string): boolean {
  return PANDOC_PAIRS.has(`${engineSourceFormat(source.toLowerCase())}->${target.toLowerCase()}`);
}

/** The reader pandoc is told for a source: pandoc reads a `.txt` file as Markdown, as it does when it takes the format from the file name (here without citations, see `MARKDOWN_READER`). */
export function pandocReader(source: string): string {
  return PANDOC_READERS[engineSourceFormat(source.toLowerCase())];
}

export function pandocWriter(target: string): string {
  return PANDOC_WRITERS[target.toLowerCase()];
}

/** The error of a path that has no pandoc: the in-process engine, or a worker where the program is not installed. */
export function pandocEngineUnavailable(detail: string): EngineUnavailableError {
  return new EngineUnavailableError(PANDOC_ENGINE_NAME, detail);
}

/** The refusal of the in-process engine for a pair only pandoc writes. */
export function assertNotPandocPair(source: string, target: string): void {
  if (!isPandocPair(source, target)) return;
  throw pandocEngineUnavailable(`Converting .${source.toLowerCase()} to .${target.toLowerCase()} needs the native pandoc engine; the in-process engine has no writer for it.`);
}

/**
 * The LaTeX definitions that pandoc 3.14's default template places before a body that uses delayed footnotes (a footnote inside a table, a
 * caption or a definition-list item is written with `\pandocfootnotemark{n}` and `\pandocfootnotetext{n}{text}` instead of `\footnote`).
 * The release notes tell a fragment written without `--standalone` to carry the definitions of the template. These lines are those of the
 * template (`templates/default.latex`, the `deferred-notes` block), wrapped in `\ifdefined` so that a document whose preamble already
 * defines them still compiles the fragment. All of it is ASCII and the macros are defined inside `\makeatletter`.
 */
const DEFERRED_FOOTNOTE_DEFINITIONS = [
  '\\makeatletter',
  '\\ifdefined\\pandocfootnotetext\\else',
  '\\protected\\def\\pandocfootnotemark#1{\\footnotemark{}%',
  '  \\expandafter\\xdef\\csname pandoc@fn@#1\\endcsname{%',
  '    \\noexpand\\pandoc@fnrestore',
  '    {\\unexpanded\\expandafter{\\@thefnmark}}%',
  '    {\\ifdefined\\Hy@footnote@currentHref',
  '       \\unexpanded\\expandafter{\\Hy@footnote@currentHref}\\fi}}}',
  '\\def\\pandoc@fnrestore#1#2{%',
  '  \\gdef\\@thefnmark{#1}%',
  '  \\ifdefined\\Hy@footnote@currentHref\\gdef\\Hy@footnote@currentHref{#2}\\fi}',
  '\\newcommand\\pandocfootnotetext[1]{%',
  '  \\csname pandoc@fn@#1\\endcsname\\@footnotetext}',
  '\\fi',
  '\\makeatother',
].join('\n');
const DEFERRED_FOOTNOTE_MACRO = /\\pandocfootnote(?:mark|text)\{/;
const DEFERRED_FOOTNOTE_GUARD = '\\protected\\def\\pandocfootnotemark#1';

/** Puts the definition block of the delayed footnote macros before `tex` when its body uses them; anything else is returned unchanged. */
export function withDeferredFootnoteMacros(tex: string): string {
  if (!DEFERRED_FOOTNOTE_MACRO.test(tex) || tex.includes(DEFERRED_FOOTNOTE_GUARD)) return tex;
  return `${DEFERRED_FOOTNOTE_DEFINITIONS}\n${tex}`;
}
