import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { writeCmykAsRgb } from './cmyk-to-srgb';

/**
 * DeviceCMYK colours of the PDF reader through the PDFium table (`cmyk-to-srgb.ts`) instead of pdf.js's polynomial.
 *
 * pdf.js converts the colour operators in its worker before the operator list reaches us (`k`, `K`, `sc` in a CMYK space, the alternate
 * space of a Separation or DeviceN colour, shading stops): the operator list carries `#rrggbb` and the operands are gone, so the
 * conversion has to change where it is made. The worker module is read, the single-colour method of its `DeviceCmykCS` (`getRgbItem`) is
 * made to call `globalThis.easyconvertCmykToRgb`, and the changed module is loaded as the worker of this thread (pdf.js runs its worker in
 * the thread in Node, and takes `globalThis.pdfjsWorker` when it is set). The buffer method that decodes the pixels of a CMYK picture
 * is left as it is. The changed copy is written to a directory only this process can read, loaded, and removed.
 *
 * pdf.js keeps the first worker module it uses for every document of the thread, so this runs before the first document of a thread.
 */

const WORKER_FILE = path.join('legacy', 'build', 'pdf.worker.mjs');
const CLASS_START = 'class DeviceCmykCS extends ColorSpace {';
const ITEM_METHOD = /  getRgbItem\(src, srcOffset, dest, destOffset\) \{\n    this\.#toRgb\(src, srcOffset, 1, dest, destOffset\);\n  \}/;
const ITEM_REPLACEMENT =
  '  getRgbItem(src, srcOffset, dest, destOffset) {\n    globalThis.easyconvertCmykToRgb(src[srcOffset], src[srcOffset + 1], src[srcOffset + 2], src[srcOffset + 3], dest, destOffset);\n  }';
const PRIVATE_DIRECTORY_MODE = 0o700;
/** The map of the original module is not beside the copy. */
const SOURCE_MAP_COMMENT = /\n\/\/# sourceMappingURL=\S+\s*$/;

interface HookGlobals {
  easyconvertCmykToRgb?: typeof writeCmykAsRgb;
  pdfjsWorker?: unknown;
}

/** The worker module with the single-colour conversion of DeviceCMYK handed to `easyconvertCmykToRgb`; null when its text is not the expected one. */
export function withAdobeCmyk(workerSource: string): string | null {
  const start = workerSource.indexOf(CLASS_START);
  if (start < 0) return null;
  const method = ITEM_METHOD.exec(workerSource.slice(start));
  if (!method) return null;
  const at = start + method.index;
  return workerSource.slice(0, at) + ITEM_REPLACEMENT + workerSource.slice(at + method[0].length);
}

async function load(): Promise<void> {
  const hooks = globalThis as HookGlobals;
  if (hooks.pdfjsWorker !== undefined) return;
  try {
    await loadPatchedWorker(hooks);
  } catch {
    // A thread that cannot write or import the copy (no writable temp directory, a missing package) keeps pdf.js's own conversion.
    delete hooks.easyconvertCmykToRgb;
  }
}

async function loadPatchedWorker(hooks: HookGlobals): Promise<void> {
  const manifest = createRequire(path.join(process.cwd(), 'package.json')).resolve('pdfjs-dist/package.json');
  const patched = withAdobeCmyk(fs.readFileSync(path.join(path.dirname(manifest), WORKER_FILE), 'utf8'));
  // A pdf.js release whose colour code differs keeps its own conversion.
  if (patched === null) return;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-pdfjs-'));
  try {
    fs.chmodSync(directory, PRIVATE_DIRECTORY_MODE);
    const file = path.join(directory, 'pdf.worker.mjs');
    fs.writeFileSync(file, patched.replace(SOURCE_MAP_COMMENT, '\n'));
    hooks.easyconvertCmykToRgb = writeCmykAsRgb;
    hooks.pdfjsWorker = await import(/* webpackIgnore: true */ /* @vite-ignore */ pathToFileURL(file).href);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

let loading: Promise<void> | undefined;

/** Makes the documents read in this thread convert DeviceCMYK colours with the PDFium table; call it before the first document. */
export function installAdobeCmyk(): Promise<void> {
  loading ??= load();
  return loading;
}
