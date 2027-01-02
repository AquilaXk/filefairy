import { PdfPostprocessError } from '../../types';
import { openPdfForEditing, type PdfAccess } from '../pdf-access';
import { loadPdfLibDocument } from '../pdf-lib-load';
import { assertPdfHeader } from '../pdf-text-document';
import {
  QPDF_COMPACT_OUTPUT_ARGS,
  runQpdfToBuffer,
  withQpdfDocument,
} from './qpdf-run';

/**
 * Structural PDF repair and Fast Web View linearization via sandboxed `qpdf`.
 * - `repairPdf`: salvages structurally damaged PDFs using qpdf's `--warning-exit-0` recovery rewrite,
 *   verifying the resulting bytes are a valid PDF and failing closed on non-PDF or unrecoverable input.
 * - `linearizePdf`: rewrites a PDF with `qpdf --linearize` and confirms the `/Linearized` dictionary.
 */

const PDF_HEADER_MAGIC = Buffer.from('%PDF-', 'ascii');
/** ISO 32000-1 §7.5.2 allows `%PDF-` within the first 1024 bytes when salvaging noisy preambles. */
const REPAIR_HEADER_SCAN_BYTES = 1024;
/** ISO 32000-1 Annex F requires the linearization dictionary within the first 1024 bytes; allow small slack. */
const LINEARIZED_SCAN_BYTES = 4096;

function assertSalvageablePdfHeader(pdf: Buffer): void {
  if (!pdf || pdf.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  const probe = pdf.subarray(0, Math.min(pdf.length, REPAIR_HEADER_SCAN_BYTES));
  if (probe.indexOf(PDF_HEADER_MAGIC) === -1) {
    throw new PdfPostprocessError('Input does not contain a PDF header and cannot be repaired.');
  }
}

async function assertReadablePdf(pdf: Buffer, action: string): Promise<void> {
  if (!pdf.subarray(0, PDF_HEADER_MAGIC.length).equals(PDF_HEADER_MAGIC)) {
    throw new PdfPostprocessError(`${action} failed: output does not start with a PDF header.`);
  }
  try {
    const doc = await loadPdfLibDocument(pdf, { updateMetadata: false, ignoreEncryption: false });
    if (doc.getPageCount() < 1) {
      throw new PdfPostprocessError(`${action} failed: repaired document contains no pages.`);
    }
  } catch (err) {
    if (err instanceof PdfPostprocessError) throw err;
    throw new PdfPostprocessError(
      `${action} failed: output could not be verified as a readable PDF.`
    );
  }
}

/**
 * Salvages and structurally rewrites a damaged PDF using `qpdf` (`--warning-exit-0`).
 * Fails closed on non-PDF input or unrecoverable structural corruption.
 */
export async function repairPdf(pdf: Buffer, access: PdfAccess = {}): Promise<Buffer> {
  access.signal?.throwIfAborted();
  assertSalvageablePdfHeader(pdf);

  const passwordStdin = access.password !== undefined ? Buffer.from(access.password, 'utf8') : undefined;
  const repaired = await withQpdfDocument(pdf, (workspace) =>
    runQpdfToBuffer(workspace, {
      args: (output) => [
        ...(passwordStdin ? ['--password-file=-'] : []),
        '--decrypt',
        ...QPDF_COMPACT_OUTPUT_ARGS,
        workspace.inputPath,
        output,
      ],
      stdin: passwordStdin ? () => passwordStdin : undefined,
      action: 'Repairing the PDF',
      signal: access.signal,
    })
  );

  access.signal?.throwIfAborted();
  await assertReadablePdf(repaired, 'Repairing the PDF');
  return repaired;
}

/**
 * Linearizes a PDF for Fast Web View (`qpdf --linearize`), verifying the emitted `/Linearized` header.
 */
export async function linearizePdf(pdf: Buffer, access: PdfAccess = {}): Promise<Buffer> {
  access.signal?.throwIfAborted();
  if (!pdf || pdf.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  assertPdfHeader(pdf);
  const plain = await openPdfForEditing(pdf, 'linearize', access);
  access.signal?.throwIfAborted();

  const linearized = await withQpdfDocument(plain, (workspace) =>
    runQpdfToBuffer(workspace, {
      args: (output) => ['--linearize', ...QPDF_COMPACT_OUTPUT_ARGS, workspace.inputPath, output],
      action: 'Linearizing the PDF',
      signal: access.signal,
    })
  );

  const head = linearized.subarray(0, Math.min(linearized.length, LINEARIZED_SCAN_BYTES)).toString('latin1');
  if (!linearized.subarray(0, PDF_HEADER_MAGIC.length).equals(PDF_HEADER_MAGIC) || !head.includes('/Linearized')) {
    throw new PdfPostprocessError('Linearizing the PDF failed: output is missing the /Linearized header.');
  }
  return linearized;
}
