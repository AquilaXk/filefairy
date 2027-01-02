import { openPdfForUnlocking, type PdfAccess } from '../pdf-access';
import { repairPageTree } from './page-tree';

/**
 * Removes the encryption and the owner restrictions of a PDF with qpdf (`--decrypt`), the way a document owner
 * unlocks a file for editing.
 *
 * A file with an open password needs it as `access.password`. Restrictions are only lifted when the caller confirms
 * the right to edit the document (`access.confirmEditRights === true`) or supplies the owner password; otherwise the
 * call answers PdfPermissionDeniedError (422). An unencrypted PDF is returned as it is. The page tree of a decrypted
 * document that loops is mended, so that the unlocked file passes the same check as any other (see page-tree). Whether
 * it loops is asked beside the decryption, so a healthy file waits for one run.
 */
export async function unlockPdf(pdfBuffer: Buffer, access: PdfAccess = {}): Promise<Buffer> {
  const { plain, pageTreeLoops } = await openPdfForUnlocking(pdfBuffer, access);
  return pageTreeLoops ? repairPageTree(plain, { knownLooping: true, signal: access.signal }) : plain;
}
