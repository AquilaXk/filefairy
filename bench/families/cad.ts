import fs from 'node:fs';
import path from 'node:path';
import { type CadTruth, scoreInk } from '../cad-ink';
import { IN_PROCESS_REPEATS } from '../config';
import { convertWithProject } from '../convert';
import type { FamilyContext, FamilyRunner } from '../context';
import { ToolRunError } from '../errors';
import { ClassRows } from '../class-rows';
import { remoteSamples, type RemoteSample } from '../corpora';
import { attemptOurs, convertsRow, speedSample } from '../public-support';
import { numberRecord } from '../ref-cache';
import { ReferenceServer } from '../reference-server';
import type { BenchRow } from '../report';
import { measuredRow, type MetricSpec, skippedGroup, SPEC, speedRowId, throughputRow, unavailableSampleRows } from '../rows';
import { wordF1 } from '../text-metrics';
import { EZDXF_PSEUDO_TOOL, runTool } from '../tools';
import { readRaster, renderPdfPage, renderSvg } from '../vector-raster';

/**
 * CAD family: 2D drawings (DXF) converted to SVG, PDF and PNG, against the office suite's drawing import and export (the
 * open-source suite that reads DXF without a CAD vendor's runtime), judged by the geometry the drawings were written from
 * (bench/cad-ink.ts): recall of the strokes, precision of the marks and the aspect ratio of the drawn box, and for PDF the
 * words of the text entities read back with `pdftotext`.
 *
 * - `plate-basic.dxf` uses only LINE, ARC, CIRCLE, LWPOLYLINE and TEXT.
 * - `plate-full.dxf` adds what drawings from the field contain: ELLIPSE, SPLINE, POLYLINE, INSERT of a block and MTEXT.
 * - DWG drawings (public samples of AutoCAD releases R13 to 2018, `meta.format` "dwg") go through the pinned open-source reader
 *   (`dwg2dxf`, an unmodified separate program) that the product also runs, and DGN samples (`meta.format` "dgn", V7 and V8) through
 *   the pinned DGN reader (`cadkit`). The truth and the reference both start from the DXF
 *   that reader writes: ezdxf reads the strokes of that DXF, and the office suite draws that DXF, so the row measures the drawing
 *   step against the reference and not the reader against itself. What the reader reads from the DWG is checked against the values
 *   AutoCAD reports for the same entities in tests/cad-dwg-reader.test.ts. The timing of the reference includes the reader.
 *
 * The public samples (bench/corpus/remote-manifest.json) are drawings from several authoring programs and versions (AutoCAD
 * R12 to 2018, OpenSCAD, BricsCAD, LibreCAD, ezdxf) in the content classes basic geometry, curves, blocks, text and
 * architecture. Their truth is not written by this repository: ezdxf (an independent DXF library) reads each file and
 * `cad.truth` of bench/reference-server.py returns its strokes (blocks inserted, arrays and nested blocks expanded, hidden
 * layers left out, curves flattened) and its text, which the same ink score then compares with each output. A drawing the
 * product refuses, or one the office suite cannot import, is a `converts` row instead of a stopped run.
 *
 * The two generated plates also go to BMP, GIF, TIFF and EPS (entry 187 of docs/policy-decisions.md), against the office suite's
 * export of the same DXF in the same format: a raster is decoded by ffmpeg and an EPS is drawn by Ghostscript at 300 dpi, then both
 * are scored by the same ink rows.
 */

const REFERENCE = 'soffice';
const SAMPLES = ['plate-basic', 'plate-full'] as const;
const TARGETS = ['svg', 'pdf', 'png'] as const;
/** Targets the two generated plates are also converted to; the public drawings are measured on the three above. */
const PLATE_TARGETS = ['bmp', 'gif', 'tiff', 'eps'] as const;
type Target = (typeof TARGETS)[number] | (typeof PLATE_TARGETS)[number];
/** Resolution at which Ghostscript draws an EPS for the ink rows: the raster EPS of the product holds a picture at 300 dpi. */
const EPS_RENDER_DPI = 300;
/** Width the vector outputs are drawn at: the drawing fills a third of an A4 page in the reference's output. */
const RENDER_WIDTH_PX = 2400;
const INK_SPECS: readonly MetricSpec[] = [SPEC.inkRecall, SPEC.inkPrecision, SPEC.extentError];
const parseInk = numberRecord(['precision', 'recall', 'extentError', 'wordF1']);
/** The pinned readers of the drawings that are not DXF, by the format their sample declares. */
const DRAWING_READER: Readonly<Record<string, string>> = { dwg: 'dwg2dxf', dgn: 'cadkit' };
const drawingFormat = (sample: RemoteSample | null): string => (sample === null ? 'dxf' : String(sample.meta.format ?? 'dxf'));
const nativeDrawingFormat = (sample: RemoteSample | null): string | null => {
  const format = drawingFormat(sample);
  return Object.hasOwn(DRAWING_READER, format) ? format : null;
};

/** A drawing the family measures: a generated plate (the name is the file stem) or a public sample (the name is its id). */
interface Subject {
  name: string;
  sample: RemoteSample | null;
}

const fixtureSubject = (name: string): Subject => ({ name, sample: null });
const publicSubject = (sample: RemoteSample): Subject => ({ name: sample.id, sample });
const caseOf = (subject: Subject, target: Target): string => (subject.sample ? `${subject.sample.id}->${target}` : `${subject.name}.dxf->${target}`);

interface Measured {
  precision: number;
  recall: number;
  extentError: number;
  /** Word F1 of the text of a PDF; 0 for the other targets, which carry no text row. */
  wordF1: number;
}

function specsOf(target: Target): MetricSpec[] {
  return target === 'pdf' ? [...INK_SPECS, SPEC.wordF1, SPEC.throughput] : [...INK_SPECS, SPEC.throughput];
}

function sofficeConvert(soffice: string, profile: string, input: string, target: string, outDir: string): string {
  fs.mkdirSync(outDir, { recursive: true });
  runTool(soffice, [`-env:UserInstallation=${profile}`, '--headless', '--convert-to', target, '--outdir', outDir, input]);
  return path.join(outDir, `${path.parse(input).name}.${target}`);
}

interface Shared {
  classRows: ClassRows;
  /** The reference server that reads public drawings with ezdxf; started on the first public drawing. */
  server: () => ReferenceServer;
}

export const runCad: FamilyRunner = async (ctx) => {
  const rows: BenchRow[] = [];
  const subjects = [...SAMPLES.map(fixtureSubject), ...remoteSamples('cad').map(publicSubject)];
  let server: ReferenceServer | null = null;
  const shared: Shared = {
    classRows: new ClassRows(),
    server: () => {
      if (server === null) {
        const plan = ctx.plan(['python3', EZDXF_PSEUDO_TOOL], 'cad truth');
        if (!plan.ok) throw new ToolRunError(plan.reason);
        server = ReferenceServer.start(plan.paths.python3);
      }
      return server;
    },
  };
  try {
    for (const subject of subjects) {
      for (const target of subject.sample ? TARGETS : [...TARGETS, ...PLATE_TARGETS]) {
        if (!ctx.inScope('cad', caseOf(subject, target))) continue;
        rows.push(...(await runDrawing(ctx, subject, target, shared)));
      }
    }
    if (ctx.quality) {
      for (const row of shared.classRows.rows('cad', () => REFERENCE)) {
        if (ctx.inScope('cad', row.case)) rows.push(row);
      }
    }
  } finally {
    await (server as ReferenceServer | null)?.close();
  }
  return rows;
};

const QUALITY_SPECS = (target: Target): MetricSpec[] => specsOf(target).filter((spec) => spec.kind !== 'throughput');
const textlessSpecs = (target: Target): MetricSpec[] => QUALITY_SPECS(target).filter((spec) => spec.metric !== SPEC.wordF1.metric);

/** Comment pairs (group code 999) at the start of a DXF: the reader writes its name there. */
const LEADING_COMMENTS = /^(?:\s*999\r?\n[^\n]*\n)+/;

/**
 * Writes the DXF of a DWG or DGN with its pinned reader, run as the product runs it: an unmodified separate program.
 * The comment pair the DWG reader starts the file with is dropped from this copy, which the truth and the office suite read: the DXF
 * reference allows it, but the office suite takes a file that does not start with a section for text and imports no drawing.
 */
function readDrawing(format: string, reader: string, sourceFile: string, dxfFile: string): void {
  if (format === 'dwg') runTool(reader, ['-y', '-o', dxfFile, sourceFile]);
  else runTool(reader, ['convert', sourceFile, dxfFile]);
  fs.writeFileSync(dxfFile, fs.readFileSync(dxfFile, 'latin1').replace(LEADING_COMMENTS, ''), 'latin1');
}

async function runDrawing(ctx: FamilyContext, subject: Subject, target: Target, shared: Shared): Promise<BenchRow[]> {
  const { sample } = subject;
  // A speed-only run times a few public samples; the others have only quality rows, which it does not measure.
  if (sample && !ctx.quality && !speedSample('cad', sample.id)) return [];
  const caseName = caseOf(subject, target);
  const sourceFormat = drawingFormat(sample);
  const nativeFormat = nativeDrawingFormat(sample);
  const readerTool = nativeFormat === null ? null : DRAWING_READER[nativeFormat];
  const tools = ['ffmpeg', 'rsvg-convert', 'pdftoppm', 'pdftotext', REFERENCE, ...(target === 'eps' ? ['gs'] : []), ...(sample ? ['python3', EZDXF_PSEUDO_TOOL] : []), ...(readerTool === null ? [] : [readerTool])];
  const plan = ctx.plan(tools, caseName);
  if (!plan.ok) return skippedGroup('cad', caseName, specsOf(target), REFERENCE, plan);
  const { ffmpeg, pdftoppm, pdftotext, soffice } = plan.paths;
  const reader = readerTool === null ? null : plan.paths[readerTool];
  const rsvg = plan.paths['rsvg-convert'];
  const dxfName = `cad/${subject.name}.dxf`;
  /** The drawing the product converts: the DXF of a plate or a DXF sample, the DWG or DGN of its sample. */
  let sourceFile: string;
  /** The DXF the truth and the reference start from: the file itself, or what the pinned reader wrote from the DWG or DGN. */
  let dxfFile: string;
  let truth: CadTruth;
  if (sample === null) {
    dxfFile = ctx.corpusPath(dxfName);
    sourceFile = dxfFile;
    truth = JSON.parse(fs.readFileSync(ctx.corpusPath(`cad/${subject.name}.truth.json`), 'utf8')) as CadTruth;
  } else {
    const cached = await ctx.remote(sample);
    if (cached === null) return unavailableSampleRows('cad', caseName, specsOf(target), REFERENCE, sample.id);
    // The office suite takes the format from the extension, so it reads the drawing under its own name.
    sourceFile = ctx.scratch(sample.id);
    fs.copyFileSync(cached, sourceFile);
    dxfFile = nativeFormat === null ? sourceFile : ctx.scratch(`${sample.id}.dxf`);
    if (nativeFormat !== null && reader !== null) readDrawing(nativeFormat, reader, sourceFile, dxfFile);
    truth = await shared.server().call<CadTruth>('cad.truth', { file: dxfFile });
  }
  ctx.log(`cad ${caseName}`);
  const input = fs.readFileSync(sourceFile);
  const profile = `file://${path.join(ctx.work, 'soffice-profile-cad')}`;
  const rows: BenchRow[] = [];
  const hasText = truth.words.length > 0;

  const ours = async (): Promise<Buffer> => (await convertWithProject(input, sourceFormat, target, {}, sample ? sample.id : `${subject.name}.dxf`)).buffer;
  // The reference of a DWG or DGN reads it with the same pinned reader first, and the timing counts that step on both sides.
  const reference = (outDir: string): string => {
    if (nativeFormat !== null && reader !== null) readDrawing(nativeFormat, reader, sourceFile, dxfFile);
    return sofficeConvert(soffice, profile, dxfFile, target, outDir);
  };
  const measure = (file: string): Measured => {
    const picture = ctx.scratch(`drawn-${target}.png`);
    if (target === 'svg') renderSvg(rsvg, file, picture, RENDER_WIDTH_PX);
    else if (target === 'pdf') renderPdfPage(pdftoppm, file, picture, RENDER_WIDTH_PX);
    else if (target === 'png') fs.copyFileSync(file, picture);
    else if (target === 'eps') runTool(plan.paths.gs, ['-q', '-dBATCH', '-dNOPAUSE', '-dSAFER', '-dEPSCrop', '-sDEVICE=png16m', `-r${EPS_RENDER_DPI}`, `-sOutputFile=${picture}`, file]);
    else runTool(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', file, '-frames:v', '1', picture]);
    const score = scoreInk(readRaster(ffmpeg, picture), truth);
    const words = target === 'pdf' && hasText ? wordF1(truth.words.join(' '), runTool(pdftotext, ['-enc', 'UTF-8', file, '-']).stdout.toString('utf8')) : 0;
    return { ...score, wordF1: words };
  };
  const rowsOf = (name: string, o: Measured, r: Measured): BenchRow[] => [
    measuredRow('cad', name, SPEC.inkRecall, o.recall, r.recall, REFERENCE),
    measuredRow('cad', name, SPEC.inkPrecision, o.precision, r.precision, REFERENCE),
    measuredRow('cad', name, SPEC.extentError, o.extentError, r.extentError, REFERENCE),
    ...(target === 'pdf' && (sample === null || hasText) ? [measuredRow('cad', name, SPEC.wordF1, o.wordF1, r.wordF1, REFERENCE)] : []),
  ];

  let converted = true;
  if (ctx.quality) {
    const classSpecs = hasText ? QUALITY_SPECS(target) : textlessSpecs(target);
    if (sample) shared.classRows.expect(sample.class, `->${target}`, [...classSpecs, SPEC.converts].map((spec) => spec.metric));
    const attempt = await attemptOurs(ours, sample !== null);
    converted = attempt.ok;
    if (sample === null) {
      const oursFile = path.join(ctx.scratch(`ours-${subject.name}`), `ours.${target}`);
      fs.mkdirSync(path.dirname(oursFile), { recursive: true });
      fs.writeFileSync(oursFile, (attempt as { value: Buffer }).value);
      const measuredReference = await ctx.refCache.value(
        'cad',
        { kind: `soffice-${target}`, tools: ['ffmpeg', 'rsvg-convert', 'pdftoppm', 'pdftotext', REFERENCE], files: [dxfName, `cad/${subject.name}.truth.json`], settings: { case: caseName, width: RENDER_WIDTH_PX } },
        parseInk,
        () => measure(reference(ctx.scratch(`ref-${subject.name}`)))
      );
      rows.push(...rowsOf(caseName, measure(oursFile), measuredReference));
    } else {
      let measuredReference: Measured | null = null;
      try {
        measuredReference = measure(reference(ctx.scratch(`ref-${subject.name}`)));
      } catch (error) {
        if (!(error instanceof ToolRunError)) throw error;
        ctx.log(`cad ${caseName}: the office suite does not convert it (${error.message.slice(0, 160)})`);
      }
      if (!attempt.ok) ctx.log(`cad ${caseName}: the product does not convert it (${attempt.reason})`);
      rows.push(convertsRow('cad', caseName, attempt.ok, measuredReference !== null, REFERENCE));
      if (attempt.ok && measuredReference !== null) {
        const oursFile = path.join(ctx.scratch(`ours-${subject.name}`), `ours.${target}`);
        fs.mkdirSync(path.dirname(oursFile), { recursive: true });
        fs.writeFileSync(oursFile, attempt.value);
        rows.push(...rowsOf(caseName, measure(oursFile), measuredReference));
      }
      shared.classRows.addCases(sample.class, sample.id, rows);
    }
  }

  if (ctx.speed && converted && (sample === null || speedSample('cad', sample.id))) {
    const timing = await ctx.time(
      speedRowId('cad', caseName),
      async () => {
        await ours();
      },
      () => {
        reference(ctx.scratch(`timing-${subject.name}`));
      },
      'heavy',
      IN_PROCESS_REPEATS
    );
    rows.push(throughputRow('cad', caseName, input.length, timing, REFERENCE));
  }
  return rows;
}
