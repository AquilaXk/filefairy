import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDownloadUrl, DOWNLOAD_BLOB_TYPE } from '../src/lib/download-href';

/** A download link to a blob the browser can display (a PDF, an image) is shown by iOS WebKit instead of saved; an untyped blob is saved. */

const created: string[] = [];

afterEach(() => {
  for (const url of created.splice(0)) URL.revokeObjectURL(url);
  vi.unstubAllGlobals();
});

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0xff]);

describe('createDownloadUrl', () => {
  it('makes an object URL of the same bytes typed application/octet-stream from a typed one', async () => {
    const typedUrl = URL.createObjectURL(new Blob([PDF_BYTES], { type: 'application/pdf' }));
    created.push(typedUrl);

    const downloadUrl = await createDownloadUrl(typedUrl);
    expect(downloadUrl).not.toBeNull();
    created.push(downloadUrl!);
    expect(downloadUrl).toMatch(/^blob:/);
    expect(downloadUrl).not.toBe(typedUrl);

    const blob = await (await fetch(downloadUrl!)).blob();
    expect(blob.type).toBe(DOWNLOAD_BLOB_TYPE);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(PDF_BYTES);
    // The typed URL stays what it was, so a preview of the result keeps its type.
    expect((await (await fetch(typedUrl)).blob()).type).toBe('application/pdf');
  });

  it('keeps an empty blob empty', async () => {
    const typedUrl = URL.createObjectURL(new Blob([], { type: 'image/png' }));
    created.push(typedUrl);
    const downloadUrl = await createDownloadUrl(typedUrl);
    created.push(downloadUrl!);
    const blob = await (await fetch(downloadUrl!)).blob();
    expect([blob.type, blob.size]).toEqual([DOWNLOAD_BLOB_TYPE, 0]);
  });

  it.each(['/api/storage/file/results%2Fjob%2Fa.pdf', 'https://example.com/a.pdf', 'data:application/pdf;base64,AA=='])(
    'leaves %s alone and reads nothing',
    async (url) => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      expect(await createDownloadUrl(url)).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );

  it('answers null for an object URL that was freed', async () => {
    const url = URL.createObjectURL(new Blob([PDF_BYTES], { type: 'application/pdf' }));
    URL.revokeObjectURL(url);
    expect(await createDownloadUrl(url)).toBeNull();
  });
});
