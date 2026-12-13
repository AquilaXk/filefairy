import { useEffect, useState } from 'react';
import { createDownloadUrl } from '@/lib/download-href';

/**
 * The `href` for a download link to `url`. An object URL is replaced, once its bytes are re-typed, by one the browser saves
 * instead of displaying (see `DOWNLOAD_BLOB_TYPE`); until then, and for any other URL (a stored result answers with
 * `Content-Disposition: attachment`), `url` itself. The re-typed URL is freed when `url` changes or the link unmounts.
 * The href is set before the tap, so the browser follows the link inside the user's gesture, as iOS requires.
 */
export function useDownloadHref(url: string | undefined): string | undefined {
  const [ready, setReady] = useState<{ source: string; href: string } | null>(null);
  useEffect(() => {
    if (!url) return;
    let current = true;
    let created: string | null = null;
    void createDownloadUrl(url).then((href) => {
      if (!href) return;
      if (!current) {
        URL.revokeObjectURL(href);
        return;
      }
      created = href;
      setReady({ source: url, href });
    });
    return () => {
      current = false;
      if (created) URL.revokeObjectURL(created);
    };
  }, [url]);
  return ready !== null && ready.source === url ? ready.href : url;
}
