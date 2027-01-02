'use client';

import { useEffect, useRef, useState } from 'react';
import { conversionFailureOf, type ConversionFailure } from '@/lib/conversion-failure';
import { SINGLE_REQUEST_FILE_MAX_BYTES } from '@/lib/plan-limits';
import { useBeforeUnloadWhileBusy } from '@/lib/queue-session-persistence';
import { getClientFormatByExtension } from '@/lib/registry-client';
import { releaseToolResult, runToolRequest, type ToolResult } from '@/lib/tools/tool-client';
import { defaultToolOptions, type MetadataEditsMap, type WebTool, type WebToolOptions } from '@/lib/tools/tool-names';

export interface ToolFileItem {
  id: string;
  file: File;
}

export type ToolPhase = 'idle' | 'running' | 'done' | 'failed';

const PDF_NAME = /\.pdf$/i;
const ARCHIVE_NAME = /\.(?:zip|7z|rar|tar|tar\.gz|tgz|tar\.bz2|tbz2|tbz|tar\.xz|txz|tar\.zst|tzst|bz2|xz|zst|gz)$/i;
const METADATA_WRITE_NAME = /\.(?:jpe?g|png|pdf|webp|tiff?|mp4|mp3)$/i;
const IMAGE_WATERMARK_NAME = /\.(?:png|jpe?g|webp|tiff)$/i;
const VIDEO_WATERMARK_NAME = /\.(?:mp4|webm|mov|mkv)$/i;
const MEDIA_PACKAGE_NAME = /\.(?:mp4|webm|mov|mkv|avi|m4v|mp3|aac|wav|flac|m4a|ogg|opus)$/i;
const IMAGE_UTILITY_NAME = /\.(?:png|jpe?g|webp|tiff?|bmp|gif|avif)$/i;
const REMOVE_EXIF_NAME = /\.(?:png|jpe?g|webp|tiff?|avif)$/i;
const TRIM_VIDEO_NAME = /\.(?:mp4|webm|mov|mkv|avi|m4v|flv|wmv)$/i;
const TRIM_AUDIO_NAME = /\.(?:mp3|aac|wav|flac|m4a|ogg|opus|wma|aiff)$/i;
const EXTRACT_AUDIO_NAME = /\.(?:mp4|webm|mov|mkv|avi|m4v|flv|wmv|mp3|aac|wav|flac|m4a|ogg|opus|wma|aiff)$/i;
/** The tools that take one file: a new file replaces the one before. */
const SINGLE_FILE_TOOLS: ReadonlySet<WebTool> = new Set<WebTool>([
  'archive-extract',
  'split',
  'rotate',
  'protect',
  'unlock',
  'watermark',
  'watermark-image',
  'watermark-video',
  'extract-pages',
  'delete-pages',
  'reorder-pages',
  'sign-pdf',
  'redact-pdf',
  'edit-metadata',
  'create-thumbnail',
  'media-package',
  'resize-image',
  'crop-image',
  'remove-exif',
  'trim-video',
  'trim-audio',
  'extract-audio',
  'page-numbers',
  'repair-pdf',
  'linearize-pdf',
  'flatten-pdf',
  'verify-pdf-signature',
  'crop-pdf',
  'nup-pdf',
]);

/** Whether `tool` takes a file of this name: PDFs for PDF tools, archives for extract, containers for metadata, images/videos for watermark/package/thumbnails, or anything for archive-create. */
export function toolAccepts(tool: WebTool, name: string): boolean {
  if (tool === 'archive-create') return true;
  if (tool === 'archive-extract') return ARCHIVE_NAME.test(name);
  if (tool === 'edit-metadata') return METADATA_WRITE_NAME.test(name);
  if (tool === 'watermark-image') return IMAGE_WATERMARK_NAME.test(name);
  if (tool === 'watermark-video') return VIDEO_WATERMARK_NAME.test(name);
  if (tool === 'media-package') return MEDIA_PACKAGE_NAME.test(name);
  if (tool === 'resize-image' || tool === 'crop-image') return IMAGE_UTILITY_NAME.test(name);
  if (tool === 'remove-exif') return REMOVE_EXIF_NAME.test(name);
  if (tool === 'trim-video') return TRIM_VIDEO_NAME.test(name);
  if (tool === 'trim-audio') return TRIM_AUDIO_NAME.test(name);
  if (tool === 'extract-audio') return EXTRACT_AUDIO_NAME.test(name);
  if (tool === 'create-thumbnail') {
    const ext = name.split('.').pop()?.toLowerCase() ?? '';
    const def = getClientFormatByExtension(ext);
    return (
      def !== undefined &&
      (def.category === 'image' || def.category === 'video' || def.targetFormats.includes('png'))
    );
  }
  return PDF_NAME.test(name);
}

export function isSingleFileTool(tool: WebTool): boolean {
  return SINGLE_FILE_TOOLS.has(tool);
}

function newItem(file: File): ToolFileItem {
  return { id: typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${file.name}`, file };
}

/** The state of one tool page: the files in order, the tool's options, and the one run on them. */
export function useToolRun(tool: WebTool) {
  const [items, setItems] = useState<ToolFileItem[]>([]);
  const [options, setOptions] = useState<WebToolOptions>(() => defaultToolOptions(tool));
  const [phase, setPhase] = useState<ToolPhase>('idle');
  const [result, setResult] = useState<ToolResult | null>(null);
  const [failure, setFailure] = useState<ConversionFailure | null>(null);
  const [skipped, setSkipped] = useState(0);
  const [surplus, setSurplus] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const shown = useRef<ToolResult | null>(null);
  useBeforeUnloadWhileBusy(phase === 'running');

  /** Ends the run in flight: its request is aborted, so its answer can no longer replace what the page shows. */
  const stop = () => {
    controller.current?.abort();
    controller.current = null;
  };

  const forget = () => {
    if (shown.current) releaseToolResult(shown.current);
    shown.current = null;
    setResult(null);
    setFailure(null);
    setPhase('idle');
  };

  useEffect(() => () => {
    controller.current?.abort();
    if (shown.current) releaseToolResult(shown.current);
  }, []);

  const firstItemId = items[0]?.id;
  const firstItemFile = items[0]?.file;
  useEffect(() => {
    if (tool !== 'edit-metadata' || !firstItemFile || firstItemFile.size === 0 || firstItemFile.size > SINGLE_REQUEST_FILE_MAX_BYTES) {
      return;
    }
    const abort = new AbortController();
    const form = new FormData();
    form.append('file', firstItemFile);
    void fetch('/api/tools/edit-metadata/inspect', { method: 'POST', body: form, signal: abort.signal })
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .then((body: unknown) => {
        if (abort.signal.aborted || !body || typeof body !== 'object') return;
        const rawFields = (body as { fields?: unknown }).fields;
        if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) return;
        const prefill: MetadataEditsMap = {};
        for (const [key, value] of Object.entries(rawFields as Record<string, unknown>)) {
          if (typeof value === 'string' && value.trim()) prefill[key] = value.trim();
        }
        if (Object.keys(prefill).length === 0) return;
        setOptions((current) => ({
          ...current,
          metadata: {
            ...current.metadata,
            set: { ...prefill, ...(current.metadata?.set ?? {}) },
          },
        }));
      })
      .catch(() => undefined);
    return () => abort.abort();
  }, [tool, firstItemId, firstItemFile]);

  const resetPrefilledMetadata = () => {
    if (tool !== 'edit-metadata') return;
    setOptions((current) => {
      if (!current.metadata?.set) return current;
      return { ...current, metadata: { ...current.metadata, set: undefined } };
    });
  };

  const add = (files: File[]) => {
    const accepted = files.filter((file) => toolAccepts(tool, file.name));
    const taken = isSingleFileTool(tool) ? accepted.slice(0, 1) : accepted;
    setSkipped(files.length - accepted.length);
    setSurplus(accepted.length - taken.length);
    if (taken.length === 0) return;
    stop();
    forget();
    resetPrefilledMetadata();
    setItems((current) => (isSingleFileTool(tool) ? taken.map(newItem) : [...current, ...taken.map(newItem)]));
  };

  const remove = (id: string) => {
    stop();
    forget();
    resetPrefilledMetadata();
    setItems((current) => current.filter((item) => item.id !== id));
  };

  const move = (id: string, delta: -1 | 1) => {
    stop();
    forget();
    setItems((current) => {
      const from = current.findIndex((item) => item.id === id);
      const to = from + delta;
      if (from < 0 || to < 0 || to >= current.length) return current;
      const next = [...current];
      const fromItem = next[from];
      const toItem = next[to];
      if (!fromItem || !toItem) return current;
      next[from] = toItem;
      next[to] = fromItem;
      return next;
    });
  };

  const reorder = (from: number, to: number) => {
    stop();
    forget();
    setItems((current) => {
      if (from < 0 || to < 0 || from >= current.length || to >= current.length || from === to) return current;
      const next = [...current];
      const [item] = next.splice(from, 1);
      if (!item) return current;
      next.splice(to, 0, item);
      return next;
    });
  };

  const clear = () => {
    stop();
    forget();
    resetPrefilledMetadata();
    setItems([]);
    setSkipped(0);
    setSurplus(0);
  };

  /** Applies the options of the dialog; the result of the options before them is dropped only when these differ. */
  const changeOptions = (next: WebToolOptions) => {
    if (JSON.stringify(next) === JSON.stringify(options)) return;
    stop();
    forget();
    setOptions(next);
  };

  /** Stops the run and leaves the files and the options as they are, ready to run again. */
  const cancel = () => {
    stop();
    forget();
  };

  const run = async () => {
    stop();
    const abort = new AbortController();
    controller.current = abort;
    forget();
    setPhase('running');
    try {
      const answer = await runToolRequest(tool, items.map((item) => item.file), options, abort.signal);
      if (abort.signal.aborted) {
        releaseToolResult(answer);
        return;
      }
      shown.current = answer;
      setResult(answer);
      setPhase('done');
    } catch (error: unknown) {
      if (abort.signal.aborted) return;
      setFailure(conversionFailureOf(error));
      setPhase('failed');
    }
  };

  return { items, options, phase, result, failure, skipped, surplus, add, remove, move, reorder, clear, cancel, setOptions: changeOptions, run };
}
