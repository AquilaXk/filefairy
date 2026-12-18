/**
 * Registry formats that are another name of the same format (an extension spelled two ways), keyed by the alias and naming
 * the format it stands for. A list of targets names each format once, so "JPG" covers JPEG and JFIF and "TIFF" covers TIF.
 */
export const FORMAT_NAME_ALIASES: Readonly<Record<string, string>> = {
  jpeg: 'jpg',
  jfif: 'jpg',
  jpe: 'jpg',
  jif: 'jpg',
  tif: 'tiff',
  htm: 'html',
  text: 'txt',
  yml: 'yaml',
  mpeg: 'mpg',
  aif: 'aiff',
  midi: 'mid',
  '3gpp': '3gp',
  djv: 'djvu',
  zstd: 'zst',
  igs: 'iges',
  stp: 'step',
  'tar.gz': 'tgz',
  'tar.bz2': 'tbz2',
  'tar.bz': 'tbz2',
  tbz: 'tbz2',
  qt: 'mov',
  mpe: 'mpg',
  wave: 'wav',
  markdown: 'md',
  lzh: 'lha',
  taz: 'tar.z',
  tlz: 'lzma',
  tzst: 'tar.zst',
  hif: 'heif',
  icb: 'tga',
  vda: 'tga',
  vst: 'tga',
};

/** The format a registry id names, with an alias resolved to the format it stands for. */
export function canonicalFormat(id: string): string {
  return Object.hasOwn(FORMAT_NAME_ALIASES, id) ? FORMAT_NAME_ALIASES[id] : id;
}

/**
 * Aliases whose files every converter reads as the format they stand for, so the converters name one format once: a `.markdown`
 * file is Markdown, whatever route (document renderer, text-to-PDF route, office suite) takes it. The other aliases are named
 * in the tables of the converters that read them.
 */
const ENGINE_SOURCE_FORMATS: Readonly<Record<string, string>> = {
  markdown: 'md',
};

/** The format the converters read a source of registry id `id` as: the id itself, except for an alias that stands wholly for another format. */
export function engineSourceFormat(id: string): string {
  return Object.hasOwn(ENGINE_SOURCE_FORMATS, id) ? ENGINE_SOURCE_FORMATS[id] : id;
}

export function isSameFormat(id: string, other: string): boolean {
  return canonicalFormat(id) === canonicalFormat(other);
}

/**
 * Each format of `items` once, by its own name. An item that is another name of a format whose own name is also in
 * `items` is dropped, an id the list holds twice stays where it first stood, and the others stay in place, so a format
 * whose own name is absent keeps every name it has.
 */
export function collapseAliases<T>(items: readonly T[], idOf: (item: T) => string): T[] {
  const offered = new Set(items.map(idOf));
  const kept = new Set<string>();
  return items.filter((item) => {
    const id = idOf(item);
    if (kept.has(id) || (canonicalFormat(id) !== id && offered.has(canonicalFormat(id)))) return false;
    kept.add(id);
    return true;
  });
}

/** The formats of `ids` other than those `own` names, each named once as `collapseAliases` names it. */
export function otherFormats(ids: readonly string[], own: readonly string[]): string[] {
  const ownFormats = new Set(own.map(canonicalFormat));
  return collapseAliases(
    ids.filter((id) => !ownFormats.has(canonicalFormat(id))),
    (id) => id
  );
}
