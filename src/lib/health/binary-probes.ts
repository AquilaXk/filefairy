import fs from 'node:fs';
import { resolveNativeBinary, type NativeBinaryName } from '../../worker/engines-binary';

/** Advisory native tools of the container, as `[component name, worker binary key]`. 7z is 7zz or 7z. */
export const ADVISORY_BINARIES: ReadonlyArray<readonly [string, NativeBinaryName]> = [
  ['soffice', 'soffice'],
  ['ffmpeg', 'ffmpeg'],
  ['ffprobe', 'ffprobe'],
  ['pdftoppm', 'pdftoppm'],
  ['pdftotext', 'pdftotext'],
  ['tesseract', 'tesseract'],
  ['7z', 'p7zip'],
  ['dcraw_emu', 'dcrawEmu'],
  ['ebook-convert', 'ebookConvert'],
  ['pandoc', 'pandoc'],
];

/** Checks that a native CLI is installed and executable; a false answer is the advisory `missing` failure. */
export async function isNativeBinaryExecutable(name: NativeBinaryName): Promise<boolean> {
  const resolved = resolveNativeBinary(name);
  if (resolved === null) return false;
  try {
    await fs.promises.access(resolved, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
