/**
 * The daily set: four to six representative pairs for each category of source format, the ones people convert most and the
 * ones that cost the most (office to PDF, PDF to office, video, AVIF). The set is fixed so that a day's numbers compare with
 * the last run and with the baseline; the weekly run covers every other advertised pair.
 */
export const DAILY_PAIRS: Readonly<Record<string, readonly string[]>> = {
  image: ['png->jpg', 'jpg->webp', 'png->avif', 'gif->png', 'heic->jpg', 'png->pdf'],
  document: ['docx->pdf', 'doc->pdf', 'pdf->txt', 'pdf->docx', 'html->pdf', 'md->html'],
  spreadsheet: ['xlsx->csv', 'xlsx->pdf', 'xls->xlsx', 'ods->csv', 'xlsx->ods'],
  data: ['csv->json', 'csv->xlsx', 'csv->parquet', 'xml->json', 'yaml->json'],
  presentation: ['pptx->pdf', 'ppt->pdf', 'odp->pdf', 'pptx->png'],
  audio: ['mp3->wav', 'wav->mp3', 'wav->flac', 'm4a->mp3', 'ogg->mp3', 'mp3->ogg'],
  video: ['mp4->gif', 'mp4->mp3', 'mp4->webm', 'avi->mp4', 'mov->mp4', 'mkv->mp4'],
  ebook: ['epub->pdf', 'epub->mobi', 'mobi->epub', 'fb2->epub', 'azw3->epub'],
  vector: ['svg->png', 'svg->pdf', 'svg->eps', 'ps->pdf'],
  archive: ['zip->tar', 'tar->zip', 'tar.gz->zip', '7z->zip', 'rar->zip'],
  font: ['ttf->woff2', 'woff->ttf', 'otf->woff', 'woff2->ttf'],
  cad: ['dxf->svg', 'dxf->pdf', 'dxf->png', 'dxf->dwg', 'step->obj'],
  subtitle: ['srt->vtt', 'vtt->srt', 'ass->srt', 'srt->ass', 'sub->srt'],
};

export function dailyPairList(): string[] {
  return Object.values(DAILY_PAIRS).flat();
}
