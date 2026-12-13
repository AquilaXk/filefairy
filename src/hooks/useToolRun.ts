'use client';

import { useEffect, useRef, useState } from 'react';
import { conversionFailureOf, type ConversionFailure } from '@/lib/conversion-failure';
import { useBeforeUnloadWhileBusy } from '@/lib/queue-session-persistence';
import { getFormatByExtension } from '@/lib/registry';
import { releaseToolResult, runToolRequest, type ToolResult } from '@/lib/tools/tool-client';
import { defaultToolOptions, type WebTool, type WebToolOptions } from '@/lib/tools/tool-names';

export interface ToolFileItem {
  id: string;
  file: File;
}

export type ToolPhase = 'idle' | 'running' | 'done' | 'failed';

const PDF_NAME = /\.pdf$/i;
const ARCHIVE_NAME = /\.(?:zip|7z|rar|tar|tar\.gz|tgz|tar\.bz2|tbz2|tbz|tar\.xz|txz|tar\.zst|tzst|bz2|xz|zst|gz)$/i;
const METADATA_WRITE_NAME = /\.(?:jpe?g|png|pdf|webp|tiff?|mp4|mp3)$/i;
/** The tools that take one file: a new file replaces the one before. */
const SINGLE_FILE_TOOLS: ReadonlySet<WebTool> = new Set<WebTool>([
  'archive-extract',
  'split',
  'rotate',
  'protect',
  'unlock',
  'watermark',
  'extract-pages',
  'delete-pages',
  'sign-pdf',
  'redact-pdf',
  'edit-metadata',
  'create-thumbnail',
]);

/** Whether `tool` takes a file of this name: PDFs for PDF tools, archives for extract, containers for metadata, thumbnails, or anything for archive-create. */
export function toolAccepts(tool: WebTool, name: string): boolean {
  if (tool === 'archive-create') return true;
  if (tool === 'archive-extract') return ARCHIVE_NAME.test(name);
  if (tool === 'edit-metadata') return METADATA_WRITE_NAME.test(name);
  if (tool === 'create-thumbnail') {
    const ext = name.split('.').pop()?.toLowerCase() ?? '';
    const def = getFormatByExtension(ext);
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

  const add = (files: File[]) => {
    const accepted = files.filter((file) => toolAccepts(tool, file.name));
    const taken = isSingleFileTool(tool) ? accepted.slice(0, 1) : accepted;
    setSkipped(files.length - accepted.length);
    setSurplus(accepted.length - taken.length);
    if (taken.length === 0) return;
    stop();
    forget();
    setItems((current) => (isSingleFileTool(tool) ? taken.map(newItem) : [...current, ...taken.map(newItem)]));
  };

  const remove = (id: string) => {
    stop();
    forget();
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
      [next[from], next[to]] = [next[to], next[from]];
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
      next.splice(to, 0, item);
      return next;
    });
  };

  const clear = () => {
    stop();
    forget();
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
