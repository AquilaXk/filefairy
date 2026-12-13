/**
 * The verdict on one downloaded output. The checks are the ones of the real-world corpus judge (bench/realworld/output-check.ts:
 * magic bytes, package parts, ZIP of pages, readable by `pdfinfo` or ImageMagick `identify`), plus a sanity read of what those
 * readers print: a PDF has at least one page of a size, a raster picture has a width and a height.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolRunError } from '../errors';
import { outputProblem } from '../realworld/output-check';
import { defaultResolver, runTool } from '../tools';
import type { Validation } from './types';

export interface ProbeTools {
  pdfinfo: string;
  identify: string;
  magick: string;
  pdftotext: string;
  ffmpeg: string;
  ffprobe: string;
}

const TOOL_NAMES: readonly (keyof ProbeTools)[] = ['pdfinfo', 'identify', 'magick', 'pdftotext', 'ffmpeg', 'ffprobe'];
const ZIP_MIME_TYPE = 'application/zip';
const RASTER_TARGETS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'tiff', 'tif', 'bmp', 'avif', 'heic']);

/** The tools of this machine by absolute path; a tool that is not installed is the empty string, as the output check reads it. */
export function resolveTools(env: NodeJS.ProcessEnv = process.env): ProbeTools {
  const resolve = defaultResolver(env);
  return Object.fromEntries(TOOL_NAMES.map((name) => [name, resolve(name) ?? ''])) as unknown as ProbeTools;
}

export function missingTools(tools: ProbeTools): string[] {
  return TOOL_NAMES.filter((name) => tools[name] === '');
}

function readPdf(tools: ProbeTools, file: string): { pages: number; width: number; height: number } | string {
  const info = runTool(tools.pdfinfo, [file]).stdout.toString('utf8');
  const pages = /^Pages:\s+(\d+)/m.exec(info);
  const size = /^Page size:\s+([\d.]+) x ([\d.]+)/m.exec(info);
  if (pages === null || Number(pages[1]) < 1) return 'pdfinfo reports no page';
  if (size === null || !(Number(size[1]) > 0) || !(Number(size[2]) > 0)) return 'pdfinfo reports no page size';
  return { pages: Number(pages[1]), width: Number(size[1]), height: Number(size[2]) };
}

function readRaster(tools: ProbeTools, file: string): { width: number; height: number } | string {
  const line = runTool(tools.identify, ['-format', '%w %h\\n', `${file}[0]`]).stdout.toString('utf8').trim().split('\n')[0] ?? '';
  const [width, height] = line.split(' ').map(Number);
  return width > 0 && height > 0 ? { width, height } : `identify reports no picture size (${line || 'no output'})`;
}

/** Why a readable output still looks wrong, or its dimensions. A tool that is not installed skips its check. */
function sanity(buffer: Buffer, target: string, mimeType: string | null, tools: ProbeTools, workDir: string): Omit<Validation, 'problem'> & { problem?: string } {
  const single = mimeType !== ZIP_MIME_TYPE && buffer.length > 0;
  const reader = single && target === 'pdf' && tools.pdfinfo !== '' ? 'pdf' : single && RASTER_TARGETS.has(target) && tools.identify !== '' ? 'raster' : null;
  if (reader === null) return {};
  const file = path.join(workDir, `sanity.${target}`);
  fs.writeFileSync(file, buffer);
  try {
    const read = reader === 'pdf' ? readPdf(tools, file) : readRaster(tools, file);
    return typeof read === 'string' ? { problem: read } : read;
  } catch (error) {
    if (error instanceof ToolRunError) return { problem: error.message };
    throw error;
  }
}

export interface OutputFacts {
  buffer: Buffer;
  target: string;
  mimeType: string | null;
  emptyInput: boolean;
}

/** Checks one output; `workDir` is removed by the caller. A reader that cannot run is thrown: that is this machine's fault, not the service's. */
export async function validateOutput(facts: OutputFacts, tools: ProbeTools, workDir: string): Promise<Validation> {
  const problem = await outputProblem(facts.buffer, facts.target, workDir, { mimeType: facts.mimeType ?? undefined, pdfinfo: tools.pdfinfo, identify: tools.identify, emptyInput: facts.emptyInput });
  if (problem !== null) return { problem };
  const seen = sanity(facts.buffer, facts.target, facts.mimeType, tools, workDir);
  return { problem: seen.problem ?? null, ...(seen.pages === undefined ? {} : { pages: seen.pages }), ...(seen.width === undefined ? {} : { width: seen.width }), ...(seen.height === undefined ? {} : { height: seen.height }) };
}

export function makeWorkDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'prodprobe-'));
}

