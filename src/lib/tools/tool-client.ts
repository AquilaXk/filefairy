import { ConversionFailedError } from '../types';
import { serverRefusal } from '../conversion-failure';
import { SINGLE_REQUEST_FILE_MAX_BYTES, UPLOAD_PART_MAX_BYTES } from '../plan-limits';
import { isWatermarkTool, MAX_TOOL_FILES, type WebTool, type WebToolOptions } from './tool-names';
import type { StoredToolJobResult } from './tool-job-store';
import { fetchJsonSafe, PollTimeoutError, pollUntil } from '../http/fetch-json';

const MAX_TOOL_POLL_WAIT_MS = 30 * 60 * 1000;

/** A file of a tool's answer, ready to download from `url`. */
export interface ToolResultFile {
  name: string;
  size: number;
  url: string;
  key?: string;
}

/** What a run answered: one file, the files of an unpacked archive, or a structured JSON report. */
export type ToolResult =
  | { kind: 'file'; file: ToolResultFile }
  | { kind: 'entries'; entries: ToolResultFile[] }
  | { kind: 'json'; payload: Record<string, unknown> };

interface ListedEntry {
  name: string;
  size: number;
  mimeType: string;
  data?: string;
  url?: string;
  key?: string;
}

const DEFAULT_ARCHIVE_FORMAT = 'zip';
const MULTIPART_URL = '/api/storage/multipart';

/** Why the server would refuse the files of a run, found before they are sent. */
export type ToolInputProblem = 'tooMany' | 'empty';

/**
 * What the server's checks (`assertToolInput`) would refuse about files on the page, so that a run is not uploaded to be turned
 * away: more files than a run takes, and a file with nothing in it. Files >64 MiB are uploaded in parts and dispatched as async tool jobs.
 */
export function toolInputProblem(files: readonly { size: number }[]): ToolInputProblem | null {
  if (files.length > MAX_TOOL_FILES) return 'tooMany';
  if (files.some((file) => file.size === 0)) return 'empty';
  return null;
}

const PDF_RESULT_SUFFIX: Readonly<Partial<Record<WebTool, string>>> = {
  rotate: 'rotated',
  protect: 'protected',
  unlock: 'unlocked',
  watermark: 'watermarked',
  'extract-pages': 'extracted',
  'delete-pages': 'deleted',
  'reorder-pages': 'reordered',
  'sign-pdf': 'signed',
  'redact-pdf': 'redacted',
  'page-numbers': 'numbered',
  'repair-pdf': 'repaired',
  'linearize-pdf': 'linearized',
  'flatten-pdf': 'flattened',
  'crop-pdf': 'cropped',
  'nup-pdf': 'nup',
};

/** The name the downloaded file of a run carries, as the server names it. */
export function resultNameOf(tool: WebTool, firstFileName: string, options: WebToolOptions): string {
  const base = firstFileName.replace(/\.[^/.]+$/, '') || firstFileName;
  const pdfSuffix = PDF_RESULT_SUFFIX[tool];
  if (pdfSuffix) return `${base}-${pdfSuffix}.pdf`;
  switch (tool) {
    case 'merge':
      return 'merged.pdf';
    case 'archive-create':
      return `archive.${options.format ?? DEFAULT_ARCHIVE_FORMAT}`;
    case 'split':
      return `${base}-split.zip`;
    case 'archive-extract':
      return base;
    case 'watermark-image':
    case 'watermark-video': {
      const ext = firstFileName.split('.').pop()?.toLowerCase() || (tool === 'watermark-image' ? 'png' : 'mp4');
      return `${base}-watermarked.${ext}`;
    }
    case 'edit-metadata':
      return firstFileName;
    case 'create-thumbnail':
      return `${base}-thumbnail.${options.thumbnail?.format ?? 'png'}`;
    case 'media-package':
      return `${base}-${options.packaging?.format ?? 'hls'}.zip`;
    case 'verify-pdf-signature':
      return `${base}-signature-report.json`;
    default:
      return utilityToolResultName(tool, base, firstFileName, options);
  }
}

const UTILITY_RESULT_SUFFIX: Readonly<Partial<Record<WebTool, string>>> = {
  'resize-image': 'resized',
  'crop-image': 'cropped',
  'remove-exif': 'no-exif',
  'trim-video': 'trimmed',
  'trim-audio': 'trimmed',
};

function utilityToolResultName(
  tool: WebTool,
  base: string,
  firstFileName: string,
  options: WebToolOptions
): string {
  if (tool === 'extract-audio') return `${base}.${options.extractAudio?.format ?? 'mp3'}`;
  const ext = firstFileName.split('.').pop()?.toLowerCase() || 'bin';
  return `${base}-${UTILITY_RESULT_SUFFIX[tool] ?? 'processed'}.${ext}`;
}

function urlOf(blob: Blob): string {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new ConversionFailedError('This runtime cannot create a download URL for the result.');
  }
  return URL.createObjectURL(blob);
}

function bytesOfBase64(data: string): Uint8Array<ArrayBuffer> {
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function toClientToolResult(stored: StoredToolJobResult): ToolResult {
  if (stored.kind === 'file') {
    return { kind: 'file', file: stored.file };
  }
  if (stored.kind === 'json') {
    return { kind: 'json', payload: stored.payload };
  }
  return {
    kind: 'entries',
    entries: stored.entries.map((entry) => ({
      name: entry.name,
      size: entry.size,
      key: entry.key,
      url: entry.url,
    })),
  };
}

function extractPresignedUrls(initBody: Record<string, unknown>): Readonly<Record<string, string>> | undefined {
  const raw = initBody.presignedPartUrls;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const urls: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && value.length > 0) urls[key] = value;
  }
  return Object.keys(urls).length > 0 ? urls : undefined;
}

async function uploadToolPartDirect(
  presignedUrl: string,
  partNumber: number,
  slice: Blob,
  signal?: AbortSignal
): Promise<{ partNumber: number; etag: string } | null> {
  try {
    const res = await fetch(presignedUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: slice,
      signal,
    });
    if (!res.ok) return null;
    const etag = res.headers.get('etag')?.trim() ?? '';
    return etag ? { partNumber, etag } : null;
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}

async function uploadToolPartChunk(
  uploadId: string,
  partNumber: number,
  slice: Blob,
  signal?: AbortSignal
): Promise<{ partNumber: number; etag: string }> {
  const chunkRes = await fetchJsonSafe<Record<string, unknown>>(
    `${MULTIPART_URL}?action=chunk&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: slice,
      signal,
    }
  );
  const chunkBody = chunkRes.data ?? {};
  if (!chunkRes.ok) throw serverRefusal(chunkBody, chunkRes.status, `Failed uploading part ${partNumber}.`);
  return { partNumber, etag: String(chunkBody.etag ?? '') };
}

async function uploadToolFileInParts(file: File, signal?: AbortSignal): Promise<{ key: string; name: string }> {
  let activeUploadId: string | undefined;
  try {
    const initRes = await fetchJsonSafe<Record<string, unknown>>(`${MULTIPART_URL}?action=initiate`, {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      json: {
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        totalSize: file.size,
        partSize: UPLOAD_PART_MAX_BYTES,
      },
      signal,
    });
    const initBody = initRes.data ?? {};
    if (!initRes.ok) throw serverRefusal(initBody, initRes.status, 'Failed starting multipart upload.');
    const uploadId = String(initBody.uploadId ?? '');
    if (!uploadId) throw new ConversionFailedError('Multipart upload did not return an uploadId.');
    activeUploadId = uploadId;
    const partBytes = typeof initBody.partSize === 'number' && initBody.partSize > 0 ? initBody.partSize : UPLOAD_PART_MAX_BYTES;
    const presignedUrls = extractPresignedUrls(initBody);
    let allowDirectPresign = Boolean(presignedUrls);

    const parts: Array<{ partNumber: number; etag: string }> = [];
    for (let start = 0; start < file.size; start += partBytes) {
      const partNumber = parts.length + 1;
      const slice = file.slice(start, start + partBytes);
      const directUrl = allowDirectPresign ? presignedUrls?.[String(partNumber)] : undefined;
      let receipt: { partNumber: number; etag: string } | null = null;
      if (directUrl) {
        receipt = await uploadToolPartDirect(directUrl, partNumber, slice, signal);
        if (!receipt) allowDirectPresign = false;
      }
      parts.push(receipt ?? (await uploadToolPartChunk(uploadId, partNumber, slice, signal)));
    }

    const completeRes = await fetchJsonSafe<Record<string, unknown>>(`${MULTIPART_URL}?action=complete`, {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      json: { uploadId, parts },
      signal,
    });
    const completeBody = completeRes.data ?? {};
    if (!completeRes.ok) throw serverRefusal(completeBody, completeRes.status, 'Failed completing multipart upload.');
    activeUploadId = undefined;
    const key = String(completeBody.key ?? '');
    if (!key) throw new ConversionFailedError('Multipart completion did not return a storage key.');
    return { key, name: file.name };
  } catch (err) {
    if (activeUploadId) {
      void fetch(`${MULTIPART_URL}?action=abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId: activeUploadId }),
        keepalive: true,
      }).catch(() => undefined);
    }
    throw err;
  }
}

async function pollToolJob(jobId: string, signal?: AbortSignal): Promise<ToolResult> {
  try {
    return await pollUntil<ToolResult>(
      async () => {
        const res = await fetchJsonSafe<{
          status?: string;
          result?: ToolResultFile;
          toolResult?: StoredToolJobResult;
          error?: string;
        }>(`/api/tools/jobs/${encodeURIComponent(jobId)}`, { signal });
        if (!res.ok) throw serverRefusal(res.data ?? {}, res.status, 'Failed polling tool job.');
        const data = res.data ?? {};
        if (data.status === 'completed') {
          if (data.toolResult) return { done: true, value: toClientToolResult(data.toolResult) };
          if (data.result) return { done: true, value: { kind: 'file', file: data.result } };
        }
        if (data.status === 'failed' || data.status === 'cancelled') {
          throw new ConversionFailedError(data.error || 'Tool job failed.');
        }
        return { done: false };
      },
      {
        signal,
        delayBeforeFirst: true,
        initialDelayMs: 100,
        intervalMs: 1000,
        backoffFactor: 1.5,
        roundDelay: false,
        maxWaitMs: MAX_TOOL_POLL_WAIT_MS,
        onAbort: () => new ConversionFailedError('Tool job cancelled.'),
      }
    );
  } catch (err) {
    if (signal?.aborted) {
      void fetch(`/api/tools/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE', keepalive: true }).catch(() => undefined);
    }
    if (err instanceof PollTimeoutError) {
      throw new ConversionFailedError('Tool job timed out.');
    }
    throw err;
  }
}

async function runMultipartToolJob(
  tool: WebTool,
  files: readonly File[],
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<ToolResult> {
  const uploaded: Array<{ key: string; name: string }> = [];
  try {
    for (const file of files) {
      uploaded.push(await uploadToolFileInParts(file, signal));
    }
    const res = await fetchJsonSafe<{
      id?: string;
      result?: ToolResultFile;
      toolResult?: StoredToolJobResult;
    }>('/api/tools/jobs', {
      method: 'POST',
      json: { tool, files: uploaded, options },
      signal,
    });
    const body = res.data ?? {};
    if (!res.ok) throw serverRefusal(body, res.status, 'The tool job failed on the server.');
    if (body.toolResult) return toClientToolResult(body.toolResult);
    if (body.result) return { kind: 'file', file: body.result };
    return pollToolJob(String(body.id), signal);
  } catch (err) {
    for (const item of uploaded) {
      void fetch(`${MULTIPART_URL}?action=discard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: item.key }),
        keepalive: true,
      }).catch(() => undefined);
    }
    throw err;
  }
}

const WATERMARK_IMAGE_DATA_URI_RE = /^data:image\/(png|jpeg|jpg);base64,(.+)$/i;

function decodeWatermarkImageBlob(
  rawImage: string,
  imageType?: 'png' | 'jpeg'
): { blob: Blob; filename: string } | null {
  const dataUriMatch = WATERMARK_IMAGE_DATA_URI_RE.exec(rawImage);
  if (dataUriMatch) {
    try {
      const mime = dataUriMatch[1].toLowerCase() === 'png' ? 'image/png' : 'image/jpeg';
      const bytes = bytesOfBase64(dataUriMatch[2]);
      return { blob: new Blob([bytes], { type: mime }), filename: mime === 'image/png' ? 'watermark.png' : 'watermark.jpg' };
    } catch {
      return null;
    }
  }
  if (/^data:/i.test(rawImage)) return null;
  try {
    const bytes = bytesOfBase64(rawImage);
    const mime = imageType === 'jpeg' ? 'image/jpeg' : 'image/png';
    return { blob: new Blob([bytes], { type: mime }), filename: mime === 'image/png' ? 'watermark.png' : 'watermark.jpg' };
  } catch {
    return null;
  }
}

/** Runs `tool` on `files` on the server (one conversion of the day's allowance) and turns its answer into files to download. */
export async function runToolRequest(
  tool: WebTool,
  files: readonly File[],
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<ToolResult> {
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes > SINGLE_REQUEST_FILE_MAX_BYTES) {
    return runMultipartToolJob(tool, files, options, signal);
  }

  const form = new FormData();
  for (const file of files) form.append('files', file);
  let serializedOptions = options;
  if (isWatermarkTool(tool) && typeof options.watermark?.image === 'string' && options.watermark.image.length > 0) {
    const decoded = decodeWatermarkImageBlob(options.watermark.image, options.watermark.imageType);
    if (decoded) {
      form.append('watermarkImage', decoded.blob, decoded.filename);
      const { image: _strippedImage, ...restWatermark } = options.watermark;
      serializedOptions = {
        ...options,
        watermark: { ...restWatermark, type: 'image' },
      };
    }
  }
  form.append('options', JSON.stringify(serializedOptions));

  const res = await fetch(`/api/tools/${tool}`, { method: 'POST', body: form, signal });
  if (!res.ok) throw serverRefusal(await res.json().catch(() => ({})), res.status, 'The tool failed on the server.');

  if (tool === 'archive-extract') {
    const { entries } = (await res.json()) as { entries: ListedEntry[] };
    return {
      kind: 'entries',
      entries: entries.map((entry) => ({
        name: entry.name,
        size: entry.size,
        key: entry.key,
        url: entry.url ?? (entry.data ? urlOf(new Blob([bytesOfBase64(entry.data)], { type: entry.mimeType })) : ''),
      })),
    };
  }
  if (tool === 'verify-pdf-signature') {
    const payload = (await res.json()) as Record<string, unknown>;
    return { kind: 'json', payload };
  }
  const blob = await res.blob();
  return { kind: 'file', file: { name: resultNameOf(tool, files[0].name, options), size: blob.size, url: urlOf(blob) } };
}

/** Frees the download URLs of a result. */
export function releaseToolResult(result: ToolResult): void {
  if (result.kind === 'json') return;
  const revokeIfBlob = (url: string) => {
    if (url.startsWith('blob:')) URL.revokeObjectURL(url);
  };
  if (result.kind === 'file') {
    revokeIfBlob(result.file.url);
  } else {
    for (const file of result.entries) revokeIfBlob(file.url);
  }
}
