/**
 * The type of the blob behind a download link. iOS and iPadOS WebKit ignore the `download` attribute of a link to a blob whose
 * type it can display (PDF, images, audio, video) and open the file in the viewer instead of saving it. A blob of this type is
 * never displayed, so the link saves it under the `download` name. The same holds in the other engines.
 * Reference: eligrey/FileSaver.js (MIT, src/FileSaver.js at 9806041b0e800979dddabbaa1b5f6ce6952d7cd7) treats this type as the one
 * that forces a save. No code is copied from it.
 */
export const DOWNLOAD_BLOB_TYPE = 'application/octet-stream';

/**
 * An object URL for the same bytes as the object URL `url`, typed `DOWNLOAD_BLOB_TYPE`. `Blob.slice` shares the bytes (and an
 * OPFS-backed file stays on disk), so nothing is copied. Null when `url` is not an object URL or cannot be read any more.
 * The caller frees the URL it gets with `URL.revokeObjectURL`.
 */
export async function createDownloadUrl(url: string): Promise<string | null> {
  if (!url.startsWith('blob:')) return null;
  try {
    const blob = await (await fetch(url)).blob();
    return URL.createObjectURL(blob.slice(0, blob.size, DOWNLOAD_BLOB_TYPE));
  } catch {
    return null;
  }
}
